# Reading this agency's data honestly: the `hub` CLI

You are an agent with a key to the Agent Read Plane. This page is how to use it
without fooling yourself.

The plane exists because of one incident. Someone asked whether a fan
had spent money in January. A tool answered with an empty list. The empty list was
true and the conclusion drawn from it was false: the money existed, the store's
record of that conversation simply started in July. Everything below is built so
that mistake is not available to you.

## The one rule

**An empty result is not an answer. `conclusion.blockers` is the answer.**

Every response carries `conclusion.blockers`: every reason, KNOWN TO THIS SYSTEM,
why this answer is narrower than the question you asked. A non empty list means
you did not read what you asked about, and each entry names why.

**An empty list is weaker than it looks, and this is the most important sentence
on this page.** It means no known narrowing condition was detected. It does NOT
mean the coverage was complete. This system runs no verified gap sweep and holds
no completeness proof for any store: that machinery was designed, found to be
unreachable on every real route, and REMOVED rather than left as a field that is
structurally always false. So "no blockers" is the absence of a known problem, not
the presence of a guarantee.

What you have instead, and what you must read every time, is:

- `capture.planes[]`: which stores were actually consulted, and the reason for
  each that was not. **The capture floor lives HERE, one per store**: a plane
  with `state: "read"` carries `captureFloor`, and that is when THAT store's
  record of the scope begins. There is no `capture.captureFloor` at the top of
  the envelope, and asking for one gets you `undefined` at the exact moment you
  are deciding whether something is absent. A floor is a fact about one store,
  so the response never claims one for itself.
- `capture.gaps[]` and `capture.sourceErrors[]`: named holes, and sources that
  failed during this read.
- `delivery.caveats[]` and `delivery.snapshotExhausted`: whether the traversal was
  stable and whether it really finished.

Report what you found AND what those said. "No transactions in the window" is a
claim about the world that nothing here can support. "No transactions found in the
window, and the archive for this thread begins 2026-07-05, so January was never
covered" is the truth. When the window sits fully inside the covered range and no
blocker fired, the honest phrasing is still "this system holds no matching
records", not "there were none".

## Three axes, read them separately

A response splits what it knows into three parts that answer different questions.
Confusing them is the whole failure mode.

**`delivery`** is about THIS RESPONSE. How many records came back, whether more
exist, what stopped it (a limit, a budget, a timeout). It says nothing about the
world. `delivery.returned: 0` means this call returned nothing, not that nothing
happened.

**`capture`** is about THE WORLD, or rather about what this system ever wrote
down. It is computed from your key's scope, the sources involved and the window
you asked for, and from nothing else. The same request with and without result
filters produces a byte identical `capture`. Inside it:

- `planes[]`: every store that could bear on your question, each marked `read`,
  `not_read`, `not_indexed` or `not_applicable`. A plane that was `read` carries
  `captureFloor` and nothing else; a plane that was not carries `reason` and no
  floor, because a floor on a store nobody opened would be a fabricated floor.
  A plane that was not read cannot support any conclusion.
- `planes[].captureFloor`: when THAT store's record of the scope BEGINS, as
  `{ at, kind }`. Read it as a lower bound: "the archive for this thread starts
  here". It is NOT a statement that nothing existed earlier; nothing in this
  system can say that. `kind: "unknown"` (and `at: null`, which means the same
  thing) means no honest floor could be computed without a scan nobody paid for,
  so treat the answer as unbounded below.
- `gaps[]`: named holes. The one you will meet most is
  `before_capture_floor`, which means your window starts earlier than the record
  does.
- `sourceErrors[]`: a source that failed during this read. Any entry here means
  the answer is provisional.
- `scopeNarrowing`: your key was granted fewer pages than the question spanned.

The shape, abridged (the real `planes` array carries EVERY plane exactly once,
which is why it is long; nothing may be silently missing from it):

```json
{
  "capture": {
    "planes": [
      { "plane": "message_archive", "state": "read",
        "captureFloor": { "at": "2026-02-21T09:14:03Z", "kind": "oldest_stored_row" } },
      { "plane": "transactions", "state": "not_read",
        "reason": "capability_not_granted" },
      { "plane": "dm_message_archive", "state": "not_indexed",
        "reason": "not_indexed_for_text_search" }
    ],
    "observedRowFloor": "2026-02-21T09:14:03Z",
    "gaps": [],
    "sourceErrors": [],
    "scopeNarrowing": { "keyGrantExcludedPages": 0, "totalPagesForQuery": 3 },
    "scopeFieldStates": {}
  },
  "conclusion": { "blockers": ["claim_not_declared"] }
}
```

Two traps in that shape. `observedRowFloor` is the minimum occurred-at of the
ROWS THIS RESPONSE RETURNED: a diagnostic, not a capture floor, and calling it
one is exactly the mistake this page exists to prevent. And the per-thread
inventory (`hub threads`) additionally carries a `captureFloor` on every ITEM:
that one is the floor for that single conversation, which is usually the number
you want to quote when you report an absence for one fan.

That item floor comes from the chat's PROVEN chain. Each thread item (and each
thread in `hub person`, and the transcript's `threadCoverage` block) carries the
chat's coverage as the Fansly Sync Engine proves it:

- `historyState`: `none` (nothing stored), `unverified` (messages stored by the
  old sync, never proven contiguous: there may be holes), `partial` (a
  contiguous chain down from a confirmed head, the start not reached yet) or
  `complete` (the chain reached the chat's first message);
- `historyProof`: `empty_page` when `complete` was proven by Fansly returning an
  empty page below the oldest message. That is the ONLY proof of completeness;
  a short page or a meeting with already-stored messages is not;
- `contiguousOldestAt` / `contiguousCount`: where the proven chain ends and how
  many messages it holds; `headConfirmedAt`: when its newest end was confirmed.

`captureFloor` is `{ "kind": "proven_chain", "at": <contiguousOldestAt> }` once
the chat has a chain (`partial` or `complete`): every message from `at` up to
the head is held, without a hole. Otherwise it stays `unknown`. On an
`unverified` chat no floor is claimed at all, because the old sync's windows
have holes. `messageCoverageStatusRaw` and `retentionLimit` are the OLD sync's
fields, kept for compatibility: `complete` there does not mean complete.

**`fieldStates`** is about ONE FIELD on ONE RECORD, plus `capture.scopeFieldStates`
for the scope as a whole, computed before any row is fetched. A field can be
observed, unobservable on this platform, or not captured. A null that is
`unobservable` is not a null that means zero.

One money trap deserves naming: **refunds**. A refunded sale keeps its
`posted` row forever on both platforms, so the sales alone never say whether
money went back. A chargeback or refund is a fact of its own: one row per
platform event in the `chargebacks` dataset (`read:datasets` + `read:money`;
`state`, `kind`, `grossMills`, `netMills`, `saleAt`, `reversedAt` with its
`reversedAtBasis`, `fanRef`, `originalTransactionRef`). Only a `linked` event
took money back (its negative row sits beside the sale); `sale_not_counted` is a
sale the platform bounced before it ever counted. OnlyFans chargebacks come
from OFAPI's walk and the ChatSpace ledger. Fansly names refunds only in its
creator statistics — a day's count and net per product type, never the fan or
the sale — so a Fansly refund arrives `unlinked`, dated its statistics day
(`reversedAtBasis: day_bucket`), with no fan and no gross, and stays so until
the owner ties it to a sale.

Declare the `refundState` claim field whenever a conclusion touches refunds.
It is decided from the refunds lanes' coverage receipts, page by page:

- `present` — an event tied to a sale (or bounced in the hold) lies in the window;
- `observed_empty` — the lanes covered the whole window and saw none: here, and
  only here, "no refund happened" is backed;
- `source_did_not_provide` — a refund the platform tied to no sale it disclosed
  (a Fansly day's refund not linked yet): it happened, whose it was is unknown;
- `captured_unparsed` — an event whose sale Hub is still looking for;
- `unknown` — the lanes went stale before the window's end;
- `not_captured` — no lane ever walked the page, or the window ends before the
  oldest day it read.

Anything but `present` and `observed_empty` comes back with a
`field_state_insufficient` blocker. Without the claim field, "no refund rows in
the window" supports only "the hub holds no record of a refund".

## What to do when blockers are not empty

Read the blocker, then act on it instead of retrying blindly.

- `claim_not_declared`: you declared no `--claim-field`, so nothing checked
  whether the fields your conclusion rests on are observable at all. This is the
  one you will see most, on every call that skips the claim. It does not
  invalidate the rows you got; it means the answer carries no observability
  verdict. Re run with a claim before resting a conclusion on it.
- `gaps_present`: `capture.gaps[]` is not empty. Read them; each names a hole and
  the remedy, if any, for that hole.
- `window_before_capture_floor`: you asked about a period earlier than the
  record. Either narrow your claim to the covered period and say so, or ask for
  hydration (below).
- `capture_floor_unknown`: no honest floor could be computed for this scope. Treat
  the answer as unbounded below.
- `plane_not_read` / `plane_not_indexed`: a store that matters was not consulted.
  Check `capture.planes[]` for the reason. `not_indexed` on search means the text
  is held but not searchable, so a miss is not evidence of absence.
- `delivery_not_exhausted`: more records exist. Follow the cursor before
  concluding anything about totals.
- `mutable_sort_key_traversal`: this response continued a cursor, and the sort key
  can change under a traversal, so a row may have moved between pages. Counts from
  a multi page traversal are approximate.
- `read_only_mode`: the plane is in its verification ramp. Everything you got is
  real, but the deployment is not yet declaring completeness.
- `source_errors_present`: something failed mid read. Re run before concluding.
- `key_grant_narrowed_scope`: parts of the question are outside your key. Say so
  rather than answering as if the whole question was covered.
- `claim_field_unobservable` / `field_state_insufficient`: the field you declared
  a claim on cannot be observed for this scope. The answer cannot support that
  claim, whatever the rows say.
- `vault_inventory_unproven`: on `vault_media` only. Either the page has no live
  album row at all (the roster was never captured) or at least one live album has
  never been walked all the way through, so what you got is a lower bound on what
  the Vault holds. Do not say "this file is not in the Vault" and do not count the
  Vault. Row-level proofs stay valid: a member's `missingSince` is only ever
  written after a complete walk of its own album, so it remains "absent from that
  walk" (never a deletion claim) even while the page-level blocker is up. The
  catalog lane walks albums under a daily call cap and a big Vault takes more than
  a day, so `/health` being green says nothing about this. Per album, the rows
  carry `lastFullWalkAt`, `fullWalkRef` and `fullWalkObservedCount` — read those
  to see which albums are proven and how old the proof is.

## Declare your claim

Most commands take `--claim-field <name>` (repeatable). Use it. Declaring a claim
tells the hub which fields your conclusion will rest on, and the response then
reports those fields' observability in `capture.scopeFieldStates` BEFORE any row
is fetched. Without a claim you get rows; with a claim you also get whether those
rows could ever have answered you.

## Asking for more data (hydration)

When the record does not reach far enough back, the remedy is to have the hub
fetch more from the platform. You never execute that yourself. Which route you
use depends on the page:

- **A page on the Fansly Sync Engine** — `hub sync-status --page-label <page>`
  shows `mode: "live"` and its `requestsEnabledAt` has passed: file a **history
  request** (next section). It needs no owner decision, reads whole chats or
  their newest N messages for up to 1000 fans at once, and reports progress and
  an estimate.
- **A page being switched** — `mode: "handover"`: neither engine reads it for a
  few minutes; both routes answer **409 `fansly_page_switching`**. Wait and
  retry, do not refile under another key.
- **An OnlyFans page**: the hydration route below; the owner decides each
  request.
- **A Fansly page outside the engine** (`off`, `shadow`): none is left in
  production. The hydration route still records the intent there, but nothing
  executes it: the owner can only reject it.

The response tells you when more data is even possible. Look at the `remedy` on
the relevant plane: a kind of `local_replay` or a hydration kind means more data
is reachable. A kind of `none` with reason `no_remedy_exists` or
`discarded_at_capture` means it is not recoverable at all, and no amount of
asking will change that. Say so plainly instead of retrying.

**The hydration route has no `hub` command.** The API serves two operations and
the `request:hydration` capability is real:

- `POST /api/v1/agent/pages/:pageLabel/threads/:conversationRef/hydration-requests`
  files one. Body: a `target` of kind `thread_backfill_before` with EXACTLY one
  of `beforeAt` / `beforeMessageRef` (a boundary, not a window: "everything in
  this thread older than X"), a `reason`, an optional `maxCalls`, and a UUID
  `idempotencyKey`. It answers **200, not 202**: on an OnlyFans page it
  records an intent and queues nothing — only an owner decision can spend a
  vendor call.
- `GET /api/v1/agent/hydration-requests/:requestRef` polls the one you filed.

**On a live engine page the hydration route is a one-fan wrapper.** The hub
files the history request for you (that chat, depth "before your boundary") and
the hydration request answers `dispatching` with `progress.executionRef` = the
history request's ref (follow it with `hub history-status --request <ref>` if
you like). Its state mirrors the history request's fan: `completed` — read to an
EMPTY page, the chat's whole history is stored; `partially_completed` — read to
your boundary, not proven complete; `failed` with `lastError: quarantined` —
Fansly keeps refusing that chat, do not refile; `failed` with `lastError:
vendor_unavailable` — the chat could not be read (not found, excluded);
`expired` — the history request was cancelled. Nobody decides it: an owner
decision on such a request answers 409 `engine_managed`. Before the page's
requests open the request stays `requested`; file it again with the same
`idempotencyKey` once they open.

What each refusal means, so you do not retry the wrong thing:

- **404**: the same static body as a request that never existed. Your key does
  not hold the page, or did not file that request.
- **409 `hydration_not_admissible`**: the plane already told you there is no
  lane for this gap. Check the `remedy` you were given.
- **409 `fansly_page_switching`**: the page is being switched to the engine;
  retry in a few minutes.
- **403 `agent_capability_missing`**: your key lacks `request:hydration`. Note
  that this is the one refusal on the plane that names a missing CAPABILITY; a
  page you were not granted, or a request that is not yours, is always the
  indistinguishable 404 above.

**Who decides your OnlyFans request.** The owner, every time: the approval
names the call, page and credit ceilings and consents to the read marking the
chat read (#158). Until then the request stays `requested`; do not refile it
under a fresh UUID. `completed` means the capture reached the end of the
vendor's history; `partially_completed` with `lastError: budget_exhausted`
means the owner's ceiling stopped it; `failed` means nothing was hydrated and a
re-run needs a new request and a new decision. The auto-approve policy
(`decision.decisionSource: "auto_policy"` on older requests) decided Fansly
requests only and is gone with the legacy Fansly lane: a Fansly request is a
history request, which needs no decision.

Since `hub` has no command for the hydration route, the useful half is still
yours to do by hand: report the specific gap (page, thread, conversation ref,
window, and the `remedy` the response carried) and hand it to the owner. That
report IS the request.

## History requests (pages on the Fansly Sync Engine)

History requests are how you read whole chats, or their newest N messages, for
many fans at once: the primary path on every page the Fansly Sync Engine runs
(`hub sync-status` shows `mode: "live"` and `requestsEnabledAt` has passed). On
a page not switched yet, or before its requests open, the hub answers **409
`history_requests_unavailable_on_page`**: use the hydration route above, and
`hub history-request` prints that fallback in `error.hint` beside the refusal.

What a request is:

- one page, 1 to 1000 fans, and a depth that is REQUIRED: `--all` (each chat to
  its first message) or `--latest N` (the newest N messages of each chat, the
  fan's and the model's). A fan is named by its Fansly account id (`--fan`), a
  chat's conversation ref (`--conversation`) or a chat link
  (`--chat-url https://fansly.com/messages/<id>`);
- a `--reason` (the hub keeps a digest only) and an idempotency key: the same key
  with the same fans answers the same request (`disposition: "coalesced"`), the
  same key with other fans is 409 `idempotency_mismatch`. Without
  `--idempotency-key` every call files a new request;
- answered at once, from the database alone: each fan's chat or why it was
  refused (`not_found`, `excluded` with `excludedReason`, `page_erased`,
  `duplicate`), what is already held, an estimate, and a state: `ready` (already
  satisfied, nothing to read), `queued`, `loading`, or `blocked` (Fansly keeps
  refusing that chat; `probeAt` says when it is asked again). A fan that cannot
  be resolved never fails the request.

Reading progress (`hub history-status`):

- `request.counts`, `request.reads` (`done`, `remainingMin`,
  `remainingEstimate`) and `request.eta`. The ETA is always TWO numbers:
  `lowerBoundSeconds` ("not less than") and `estimateSeconds`, labelled
  `basis: "estimate"`. Fansly does not say how long a chat is, so there is no
  upper bound: never quote the estimate as a promise.
- The time is the reads at `eta.ratePerHour`, the rate the page's budgets leave
  this request (about 800 reads an hour on a busy page, shared round robin with
  the page's other open requests). `eta.limitedBy` names the budget that sets it:
  `family` (the chat list, a chat's detail and `/message` share 15 a minute —
  the usual one), `route` (`/message` itself, when it runs slower) or `page`
  (the page's pause, when the page is busy with other work). `eta.slowdown`
  (non-null) says `/message` runs below its budget on that page since Fansly
  answered 429; it is already in the rate and does not lift by itself.
- `eta.hold` (non-null) is a stop in force: nothing is read until `until` —
  the page's hold, or the `/message` route's own after a 429 (`scope`). It is
  NOT in the seconds above: the reads start when it ends. `until: null` means no
  known instant ends it (the page needs new credentials or the operator).
- `waitingReason` / `waitingUntil` say why the request, or one fan, waits right
  now (`pacer`, `class_share`, `paused`, `page_hold`, `route_hold`,
  `ownership_unconfirmed`, ...). They are body fields, never blockers.
- a fan is `ready` once satisfied: `all` only when its chat is `complete` with
  `historyProof: "empty_page"`; `latest N` once the contiguous chain from the
  anchor (the chat's head when the request was filed) holds N messages, or the
  whole chat is proven shorter. Every loaded message is in the transcript as soon
  as it is read; nothing waits for the request to finish.

Who sees what: you see, and may cancel, the requests of EVERY requester on your
pages (other agents and the owner), shown by `requesterKind` only. A request on
a page outside your grant is the plane's one static 404. Filing and cancelling
need `request:hydration`; everything that returns fans' chat refs (filing,
status, list) also needs `read:messages`.

These answers always carry `claim_not_declared` and `capture_floor_unknown` (a
request is a statement about work, not about how far back the store reaches),
so `--fail-on-partial` would turn every one of them into exit 3. Do not use it
here; read `data.request.state` and the counts.

```
hub history-request --page-label lora-1 --fan 438766025723355136 \
  --chat-url https://fansly.com/messages/810272281019305984 \
  --all --reason "spend audit for the July campaign"
hub history-request --page-label lora-1 --file fans.txt --latest 200 \
  --reason "context before outreach" --idempotency-key 7f9d3c2e-1b4a-4c8e-9f20-3a5b6c7d8e9f
hub history-status --request 7f9d3c2e-1b4a-4c8e-9f20-3a5b6c7d8e9f --state blocked
hub history-list --page-label lora-1 --state open
hub history-cancel --request 7f9d3c2e-1b4a-4c8e-9f20-3a5b6c7d8e9f --reason "superseded"
```

`--file` holds one fan per line: an account id, a chat link, or
`conversation:<ref>`, of the `--page-label` page; a line `pageLabel<TAB>fan`
names its own page instead (then `--page-label` is needed only for fans without
one). Blank lines and `#` comments are skipped, and a fan named twice on a page
is sent once. A create answers with the first 200 fans; page the rest with
`hub history-status --cursor` (the create's `delivery.nextCursor` works as is).

You never split a list yourself: when the fans span several pages or one page
has more than 1000 of them, `hub history-request` files one request per page and
per 1000 fans, and its document turns COMPOSITE (`composite.calls`, one result
per request in `data.requests`, exactly as `history-request-batch` prints them
below; with `--idempotency-key` every request derives its own key from it). One
page and at most 1000 fans is one call with the operation's own document.

Two commands are COMPOSITE: several calls of one operation, one document.

```
hub history-request-batch --file pages.tsv --all --reason "Q3 whale review" \
  --idempotency-key 0c6f5e1a-2b3d-4e5f-8a9b-1c2d3e4f5a6b
hub history-status --request 7f9d3c2e-1b4a-4c8e-9f20-3a5b6c7d8e9f --wait --poll-seconds 60
```

- `history-request-batch` reads `pageLabel<TAB>fan` lines, files one request per
  page and per 1000 fans, and prints one result per request (`ok`,
  `disposition`, `request`, or the refusal's metadata with its `hint`). If any
  request was refused it exits 4, and the others are still filed and listed. With
  `--idempotency-key` a re-run files nothing twice: every chunk derives its own
  key from it.
- `history-status --wait` polls, every `--poll-seconds` (at least 15, default
  30; each poll is one call of your budget), until the request is `done` or
  `cancelled` or `--max-wait-seconds` (default 7200) runs out, and prints only the
  last answer with `composite.finished`. A request with a `blocked` fan stays
  open while Fansly keeps refusing that chat, so `finished: false` at the end is
  a normal outcome: read the counts.

## What the sync engine is doing (`hub sync-status`, `hub sync-why`)

The Fansly Sync Engine keeps one queue of work per page and can say why any of
it waits. Two read-only commands show it; both need `read:datasets`:

- `hub sync-status [--page-label]` — per page: the mode (`off`, `shadow`,
  `handover`, `live`), the pause record (the owner's setting, the smallest gap
  between sends over the last hour, sends closer than the setting over the last
  day — the rule says 0), sends in the last hour by class (`urgent`,
  `requests`, `planned`), the queue by class (`runnable`, and `waitingByReason`
  counts), page and resource holds, breakers, quarantined work, and the
  progress of open history requests.
- `hub sync-why --page-label --resource <key> [--subject <id>]` — the open work
  rows of one registry key (or the newest closed one of a named subject), each
  with `waitingReason` / `waitingUntil`, the demand and applied revisions, the
  breaker and the last attempt. For a resource whose subjects are chats or fans
  (`dm-messages.head`, `.catchup`, `.history`, `dm-conversations.find`,
  `.detail`, `dm-live.deletions`, `fan-profiles.probe`) the key also needs
  `read:messages`.

Both answer from the page's journal: what the engine actually asked Fansly and
why the rest waits. Every page the engine runs is `live`; a page that is `off`
(or was left in `shadow`, a mode nothing runs any more) has no actor, so its
queue is empty or waits on `ownership_unconfirmed`. Shadow mode is gone: the
`shadow` block of a page's status is always `null` and `shadow` on a work row
always `false` (the fields stay on the wire only). The waiting reasons are the closed
list above (`not_due`, `pacer`, `class_share`, `page_hold`, `route_budget`,
`route_hold`, `resource_hold`, `subject_breaker`, `blocked_by_vendor`,
`quarantined`, `paused`, `dependency`, `ownership_unconfirmed`, `running`);
`route_hold` is a 429's hold of the route the work reads (until
`waitingUntil`), `route_budget` that route's own pace. Like history progress they are body
fields, and the envelope always carries `capture_floor_unknown` because the
engine's queue is not captured platform data.

```
hub sync-status --page-label lora-1
hub sync-why --page-label lora-1 --resource transactions.head
hub sync-why --page-label lora-1 --resource dm-messages.head --subject 810272281019305984
```

## A chat Fansly stopped serving (`hub thread-availability`)

Fansly can stop serving one chat to one page: the fan blocked the page, or
deleted the account. Every read of that chat then gets Fansly's own error, and
the Fansly Sync Engine keeps an **unavailability episode** of the page and the
chat: `refusing` from the first refusal, `established` at the fifth, after
which the engine stops reading the chat in the background (only a new message
in it asks for one read, not before `retryNotBefore`). Chatters still see the
messages the socket showed, but `hub transcript` (confirmed messages only) stops
growing, and a history request for the chat is refused (`excluded`,
`chat_unavailable`).

`hub thread-availability --page-label <page> --conversation <ref>` reads that
episode for ONE chat. It needs `read:messages`, reads the database only (no
message text, no request to Fansly) and answers the operation's own document
plus a one-line `note` that says what the answer means:

- `data.episode` is the chat's OPEN episode: `state`, `openedAt`,
  `establishedAt`, `lastRefusalAt`, `refusals`, `retryNotBefore`, `ownerNote`
  (`text` and `at`, the owner's own observation) and `cause`.
- **`episode: null` means no open episode is recorded. It is NOT proof that
  Fansly serves the chat**: an episode opens only when a read of the chat is
  refused, so a chat nobody has read since, a chat whose episode ended, and
  every chat of a page the engine does not run (OnlyFans included) all answer
  null.
- `cause` is a likelihood, never a proof: `unchecked` (deleted or blocked,
  nobody checked), `probably_blocked` (the account exists when looked up
  without a login), `probably_deleted` (it does not). The check is Hub's
  public account reader, which runs only while the owner keeps it on: a
  partner it has not checked yet says `unchecked`.
- A page outside your grant and a conversation ref the page holds no thread
  for are the plane's one static 404 (`code: "not_found"`, exit 4).
- On a hub older than this route the CLI prints `data: null`, the note
  `state unknown: the server has no availability route`, and exits 0: the
  state is unknown, not "served".

```
hub thread-availability --page-label lora-1 --conversation 810272281019305984 --pretty
```

## Spenders of the model's other pages (`hub cross-spenders`)

A model has several pages (lora-1, lora-2, lora-3 on Fansly; lora-of and
lora-vip-of on OnlyFans). A fan who spends on lora-2 often follows lora-1 for
free, and a mass message lora-1 sends to every follower lands in his chat with
lora-1 out of place. `hub cross-spenders --page-label lora-1` lists these fans:
the TARGET page's audience who paid the SOURCE pages, the set such a message
should leave out ("Excluded lists" in Fansly's mass message composer).

- **Audience** of the target: its followers and/or subscribers
  (`--audience followers|subscribers|any`, default `any`).
- **Sources**: by default the other pages of the target's model on its
  platform (lora-1: lora-2 and lora-3); `--source lora-2,ari-1` (or repeated)
  names them; `--source all` takes every other page of the platform in your
  grant. One platform only: a fan is one identity across the pages of a
  platform, never across platforms, so a source on the other platform, or the
  target itself, is a 400; a source outside your grant is the plane's 404.
- **Thresholds**, in dollars: the fan paid the sources together at least
  `--min-source-spend` (default: any spend) and the target at most
  `--max-target-spend` (default 0: never paid it; `any` lifts it). Money is
  what the fan paid (`fan_spend_lifetime`, gross); the wire carries mills
  (1000 = $1).
- **A row**: the fan's id, username and name; his membership of the target
  (`isFollower`, `followerSince`, `isSubscriber`, `subscriptionExpiresAt`);
  `targetSpendMills`, `sourceSpendMills`, `lastSourceTransactionAt`, `sources`
  (each source page he paid, with its gross and last transaction); and
  `accountLookupMissAt` when the target's last account answer did not return
  him (deleted the account or blocked the page: the row stays). Largest
  source spend first.
- **The summary** counts the whole set on every page of it (`qualifying`,
  and per source the fans who paid it and what they paid it) and says how
  fresh it is: `audience.newFollowersReadAt` (the newest follows were read,
  hourly: a later follower is not in it yet), `audience.followersWalkedAt` (the
  last certified full followers walk, daily: an unfollow leaves only at one),
  `audience.subscribersWalkedAt`, and per source `transactionsFloorAt`, the
  oldest transaction Hub stores for the page (the spend rollup can be older).
  A source with no stored transaction makes the floor unknown, and the answer
  carries `capture_floor_unknown`.
- Needs `read:datasets` and `read:money`. A call answers one page of the set
  (50 fans, `--limit` up to 200) and a cursor to the next; `--all` follows the cursors and prints the whole set in one document
  (COMPOSITE: `data.items` holds every fan once, `data.calls` each call's
  delivery). Use `--all` whenever you need the full list.

```
hub cross-spenders --page-label lora-1 --all --pretty
hub cross-spenders --page-label lora-1 --min-source-spend 20 --all
hub cross-spenders --page-label lora-1 --audience followers --source all --max-target-spend any --all
```

**The list on Fansly.** On the pages the owner turns it on for, Hub keeps a
Fansly user list of the page equal to this set, labelled «Спендеры других
страниц · хаб»: whoever composes the page's mass message picks it under
"Excluded lists". About every 6 hours (and within 10 minutes of a change of
the setting) Hub reads the list, recomputes the set and adds the missing fans
and removes the rest, 50 a request at the page's pace. Notes:

- The list is Hub's: a fan someone adds by hand is removed on the next sync.
  A fan the page's account lookup no longer returns (`accountLookupMissAt`) is
  neither added nor removed: nothing reaches him anyway.
- A sync that would remove more than half the list (and more than 3 fans), or whose
  set came back empty while the list is not, withholds every removal (the adds
  still go) and says so in its receipt: a broken audience walk never empties
  the list.
- Each write is sent once. One that fails or may have gone ends that sync;
  the next one, an hour later, re-reads the list and recomputes (never a
  retry). A list created whose answer was lost is found by its label.
- Writes go through the page's browser like every Hub write: while the page's
  publishing is off they wait, and nothing is touched.
- Turned on per page by the owner's setting `crossSpendersLists` (JSON keyed
  by page label; `{}` takes the defaults of this command: sources `model`,
  `minSourceSpendMills` 1, `maxTargetSpendMills` 0, audience `any`, the label
  above). On the server: `node /app/apps/runtime/dist/cli.js config set
  crossSpendersLists '{"lora-1":{},"lora-2":{}}' --expected-version <n> --note
  "<why>"` inside `agency-hub-api-1` (`config get crossSpendersLists` first).
  Turning a page off leaves its list on Fansly as it is (delete it there by
  hand); a new label makes a new list.
- Each sync's receipt (the list's id and label, its size before and after,
  added, removed, what was withheld and why, when) is the result of the page's
  `fan-set-lists.sync` row: `cli.js sync work list --page lora-1 --resource
  fan-set-lists.sync`. The list's size is also in the page's lists as the
  `fan-lists.poll` read them.

## Drafting wall posts (`hub publication-*`)

Hub publishes posts on the pages' walls, Fansly and OnlyFans, and fills vault
albums on both. **Agents prepare, a person approves, Hub publishes.** Your key
needs `write:publication_drafts` (the owner grants it per key); without it every
`publication-*` command is a 403 `agent_capability_missing`, and the CLI prints
that hint. With `approve:publications` as well, you approve drafts yourself —
`hub publication-approve --id <id> --version <v>`, and only after the owner
said «да» in the chat to exactly those drafts (show the draft first: page,
kind, text or title, files in order, time). With `approve:vault_albums` instead,
you approve vault albums on the word of the person who asked and nothing else:
fans do not see an album, and any other kind is refused with `kind_not_allowed`.
You cancel only what your key
drafted, and only before Hub hands it to the platform (below); you take a post
off the platform's schedule only with `withdraw:publications` and delete a
published one only with `delete:posts` on the owner's word for that post (see
"Taking a post off the schedule"), you never switch publishing on, and nothing you draft
reaches a platform before it is approved. Drafts are writes, not reads: the conclusion envelope above is not
on these answers.

The path of one post:

1. **Pick the files.** `hub publication-media --page-label lilly-1 --type video
   --publish-at 2026-10-30T18:00:00Z` lists the page's files newest first (by
   the platform's media id, which grows with every upload). Each carries
   `mediaRef` (what the draft names), `type`, `mimeType`, `width`, `height`,
   `durationMs`, `byteSize` (mostly null: neither platform says), and:
   - `lastPost`: the newest post Hub collected on THIS page that carries the
     file (`at`, `postRef`). On Fansly through the offer or bundle that wraps
     the file, on OnlyFans by the vault id. **`null` is not proof the file
     never went out**: Hub reads OnlyFans posts every 6 hours;
   - `nearestPublication`: the page's live publication (approved, on its way,
     on the platform, or unknown) with this file, closest in time to
     `--publish-at` (`id`, `publishAt`, `status`);
   - `platformSchedule`: the entry of the platform's own schedule with this
     file, put there by hand or by another tool (`at`, `postRef`), from the
     page's latest schedule read — closest to `--publish-at`. A read is hourly
     at most, so a booking made minutes ago may not show yet;
   - `repostWithinThreshold`: the last post, that publication or that
     schedule entry is closer to `--publish-at` than the page's
     `repostThresholdDays` (default 30). A draft with this file at that time
     is blocked unless marked as a repost.
   On Fansly the list is the media Hub collected for the page; on OnlyFans it
   is the vault of the page's current OnlyFansAPI account, ready and viewable,
   because those are the only files that can be posted there. `--publish-at`
   defaults to now. `--limit` is 1 to 200 (default 100); continue with
   `--cursor`, which carries `--type`, `--publish-at` and `--limit` (resending
   them is a 400).
2. **Draft.** `hub publication-create --page-label lilly-1 --kind fyp_post
   --text-file caption.txt --media vault:<mediaRef> --publish-at
   2026-10-30T18:00:00Z --idempotency-key <key>`, or the body as JSON in
   `--file` (flags override its fields). Kinds: `fyp_post` (Fansly only:
   everyone sees it, For You included), `subscriber_post` (Fansly: `--tier`
   narrows it to tiers, several tiers mean any of them; with `--price-mills`
   its subscribers see it free and anyone else may buy it, optional
   `--preview` files), `paid_post` (`--price-mills`, optional `--preview`
   files; on Fansly `--subscribers-only true` lets only subscribers buy it —
   of `--tier`, or of every tier), `story` (exactly one file, no walls, tiers
   or expiry). Fansly posts go to `--wall` walls, none named means the page's
   default wall; `hub publication-targets --page-label <page>` lists the page's
   walls and tiers by name (no prices) — the refs `--wall` and `--tier` take;
   `--pin-wall` pins the post on one of them; `--reply-lock
   followers|subscribers` (repeatable, any of them) says who may reply.
   A Fansly post may carry more attachments after its own, each with its own
   audience — a free teaser and a paid set in one post: `extraAttachments`
   in the `--file` body, a list of `{access: "everyone" | "subscribers" |
   "paid", media: [...], previews: [...], tierRefs, priceMills,
   subscribersOnly}` (`previews[i]` is `media[i]`'s; a price as on a post,
   and only with one, previews). At most 4, and 20 files in all.
   `--expires-at` takes a post off the wall (`none`: never). The answer is the
   draft with Hub's `findings` and `blocked`.
   **A vault album** (Fansly and OnlyFans, `--kind vault_album`; OnlyFans is
   below): `--text` is the album's
   title, the files in `--media` order are the album as it should be — new
   files go up into the vault, the album with that title is made when the page
   has none, and every file is added in one request so the album shows them in
   your order (re-adding a file it holds moves it; nothing is removed from the
   album: files you leave out sink below yours). To name the album by its id
   instead, put `vaultAlbumRef` in the `--file` body: an album of the page Hub
   knows (its album listing, or a publication of the page), whatever its title
   now. `publication-get` prints it and `--file` keeps it, so an album sent
   again from that answer goes into the same album even after a rename. Hub
   records the album on the publication as soon as its send knows it; right
   before it would make one it looks for the page's album with that title
   again, uses it when there is one, and stops (`missed`,
   `not_sent:album_title_ambiguous:<n>:<ids>`) when there are several. Once
   the files are in, Hub reads the album back (its top, as many cards as it
   added), renames each card that read shows named otherwise than its file,
   and calls it `published` only when the album holds every file in your
   order, each card named as its file (a file that failed for itself is
   named in `files_failed`); anything else is `unknown` with what differs:
   `files_missing:<n>:<names>`, `order_differs:<place from the top>:<name>`,
   `cards_not_renamed:<n>:<names>`, `album_not_read:<why>`. Up to 300 files; no walls,
   tiers, price, previews or expiry; `--publish-at` now. A file not yet on the
   platform is uploaded to Hub first: `hub publication-file-upload --page-label
   <page> <file…>` reads each file's SHA-256, asks Hub which of those bytes the
   page's model holds (`POST /api/v1/agent/pages/<page>/publication-files/lookup`,
   `{files: [{sha256, byteSize}], keep}`: only that model's files answer, and
   `keep: true` restarts their 7 days as an upload of the same bytes would) and
   sends only the others, each streamed whole from disk (any size up to Hub's
   limit, `--parallel` at a time, default 2; a lost network or a restarting Hub
   is waited for up to 15 minutes per file, and the same bytes answer the same
   file); it answers per file `media: "file:<id>"`, what `--media` takes, and
   `notSent: true` for a file Hub held. The file's name is the card's name in
   the vault, so name files as ContentOps does (`PPV-016_slug_pic01.jpg`). A
   whole pack's folder in one call: `hub vault-album-draft --page-label <page>
   --title <title> <folder>` takes its photos and videos (not subfolders, not
   hidden files) in name order, `IMG_2` before `IMG_10`, the first on top of the
   album, uploads them and drafts the album; the same command again after a
   break sends only what Hub lacks. `--dry-run` lists the order, sizes, totals
   and the files Hub holds already (`inHub`) and uploads nothing — show that to
   the owner first. Both refuse, before any upload, a file Hub would refuse
   (HEIC, not a photo or video, empty); the album also a folder holding the same
   file twice (`duplicates`). One page per command; several pages are one
   question to the person and one run per page (the bytes go to Hub once: the
   model's files serve each of its pages).

   **An OnlyFans vault album** costs OnlyFansAPI credits, and its order is the
   files' upload time: Hub uploads them one by one from the folder's end, so the
   first is on top; a file added later (a re-send, by hand) lands on top; files
   have no names there; a file uploaded by hand Hub does not recognise and
   uploads again. The price comes before «да»: `POST
   /api/v1/agent/pages/<page>/vault-album-quote` (`{title, albumRef?, files:
   [{sha256, byteSize, name}]}`, sends nothing to the platform) answers the
   album (`new`, `found` with its id and file count, `similar` titles), per
   file its credits, `onPage` (Hub uploaded these bytes to the page before:
   not paid, they keep their old date) and `tooBig` (over the link limit
   `linkMaxBytes`: added by hand), `expectedOrder` when it is not the folder's,
   the sum in credits and dollars, the albums' day account (ceiling, spent,
   left, balance) and whether sending is on and why not; `walkRequested: true`
   means Hub's list of the page's albums is older than an hour and a walk is
   asked for — ask again in a minute or two. `vault-album-draft` asks it
   before reading the files and again with their hashes, waits up to 3 minutes
   for that walk, and on `--dry-run` prints `price`, `account`, `albumFound`,
   `byHand`, `linkMax`, `onPage`, `expectedOrder`, `sending`. The real run
   needs `--max-credits <the price the person said «да» to>` and stops before
   any byte goes to Hub when the price is above it
   (`stopped: price_over_max_credits`); a similar title without an exact one
   stops it (`album_title_similar`) unless `--album-ref <id>` names the album
   or `--new-album` says it is new on purpose; a walk still running stops it
   the same way (`album_list_not_read`). Files over the link limit are not
   uploaded to Hub nor drafted: `byHand` names them. «Да» allows the upload
   and the approval of those albums at that price; Hub keeps the price with
   the approval and stops the uploads at +10 % over it. An album dearer than
   the whole day's ceiling goes back to `draft` (`album_over_daily_credits`).
   `publication-get` carries `albumRun` (step, files by outcome, the file
   going up, credits spent of the estimate, the stop reason) and a one-line
   `note` of it.

   **Renaming a Fansly vault album** (its own title, not a card's): `hub
   vault-album-rename --page-label <page> --album "<its exact title now>"
   --title "<new title>"`, or `--album-id <id>` instead of `--album`
   (`POST /api/v1/agent/pages/<page>/vault-album-renames`, `{album | albumRef,
   title}`). The album is one of the page's albums Hub knows; refused, nothing
   sent, when the title names none (`album_not_found`) or several
   (`album_title_ambiguous`, `albums` lists them: ask which, then
   `--album-id`), when it is its title already (`title_unchanged`) or another
   album's (`title_taken`), or while an earlier rename of it is under way or
   ended unknown. No approval (fans do not see albums), the same rights as
   approving one. `accepted` is ONE command on the page's engine: follow it
   with `hub vault-album-rename-get --page-label <page> --id <commandId>` —
   `renamed` (Hub's copy holds the new title), `unknown` (never sent again:
   tell the owner), `rejected`, `not_sent` (ask again). The same rename asked
   again answers where it stands. OnlyFans albums are not renamed here.

   **Taking cards out of a Fansly vault album, deleting a whole album**:
   ONLY on the owner's «да» for those very cards or that very album; the files
   stay in the vault and in every other album either way. `hub
   vault-album-remove --page-label <page> --album "<its exact title now>"
   --media-ref <media id> [--media-ref …] --reason "<whose «да», why>"`, or
   `--album-id <id>` instead of `--album` (`POST
   /api/v1/agent/pages/<page>/vault-album-removals`, `{album | albumRef,
   mediaRefs, reason}`): up to 100 cards, each one Hub knows in that album
   (refused `media_not_in_album`, nothing sent, `notInAlbum` names them),
   all in one request. `hub vault-album-delete --page-label <page> --album
   "<its exact title now>" --reason "<whose «да», why>"` (`POST
   …/vault-album-deletions`, `{album | albumRef, reason}`): refused
   `album_in_use` while a Hub publication in draft, approved or submitting
   would fill the album (`publications` names them); one delete of an album
   ever. Both: the same rights as a rename, refused `album_not_found` /
   `album_title_ambiguous` as it is, the reason in the owner's audit.
   `accepted` is ONE command on the page's engine, never sent again: follow
   it with `hub vault-album-remove-get` / `hub vault-album-delete-get
   --page-label <page> --id <commandId>`. After Fansly's answer Hub reads for
   itself: `removed` only when its read of the whole album shows none of the
   cards, `deleted` only when the page's album list no longer has it; else
   `unknown` (a removal's `stillInAlbum` names the cards still there): tell
   the owner, do not ask again. Hub's knowledge follows those reads (a deleted
   album's title makes a new album on a later vault-album draft).
3. **Follow it.** `hub publication-list --page-label lilly-1 [--status draft]
   [--from … --to …]` (by publish time) and `hub publication-get --id <id>`
   (a draft's findings re-checked now, the status journal). To poll your own:
   `hub publication-changes --since <time>` (`GET /api/v1/agent/publications/changes?since=…&limit=…`)
   — the publications YOUR key drafted on your pages whose `updatedAt` is at or
   after `--since`, oldest change first, with `status`, `statusReason`,
   `platformPostRef` (`vaultAlbumRef` for an album) and the times; `--cursor`
   continues it. Keep the greatest `updatedAt` you saw and ask again from it
   minus an overlap: a row may come twice, none is skipped.
4. **Edit.** `hub publication-edit --id <id> --file draft.json` (and/or flags).
   The body REPLACES the draft: a field you leave out resets to its default.
   Start from `publication-get`'s answer: `--file` takes that document as is
   and keeps its `version`. Only the drafts your key wrote, only while draft
   or approved; editing an approved one returns it to draft, to be approved
   again. A newer version on the hub is 409 `publication_version_conflict`:
   read it again. A key issued to replace yours is still you: what the old one
   drafted stays yours to poll, edit and cancel.
5. **Cancel.** `hub publication-cancel --id <id>`
   (`POST /api/v1/agent/publications/<id>/cancel`): a publication your key
   drafted, while it is a draft or approved — Hub has not handed it to the
   platform yet (an approved post goes into the platform's own schedule within
   minutes, however far ahead its time: owner 2026-12-01). Later a cancel no
   longer applies, 409 `publication_handed_to_platform`: it is a
   withdrawal then (`hub publication-withdraw`, below). Someone else's is 409
   `publication_not_editable`; a cancelled one answers as it is, so a retry is
   safe.

The idempotency key is required: the same key with the same body answers the
same draft, the same key with another body is 409 `idempotency_mismatch`. One
key per post you intend (a uuid kept with your plan); a retry with the same key
never makes a second draft.

**Money is mills.** `priceMills` is an integer count of mills: 1000 = $1, so
$9.99 is 9990. Never dollars, never cents. The price range of a page is the
owner's; Hub never decides money and neither do you: take the price from the
task.

**The repost flag** (`--repost true`, "перезалив") says the file goes out
again on purpose. It turns `repost_within_threshold` from blocking into a
warning; set it only when the task asks for a repost, never to get past the
check.

What a finding means (`findings[]`: `code`, `severity`, and `mediaKey`, `at`,
`postRef`, `publicationId`, `detail` where they apply). A blocking one means a
person cannot approve the draft as it is:

| Code | Severity | Means | Do |
|---|---|---|---|
| `publish_time_past` | blocking | The publish time is not in the future. | Move it. |
| `publish_time_far_future` | warning | The publish time is more than `detail.days` (90) days ahead: the day or the year mistyped? | Check the date with the task; if it is right, nothing. |
| `media_not_on_page` | blocking | The vault file is not this page's (OnlyFans: not in the ready vault of its current account). | Pick from `publication-media`. |
| `file_of_another_model` | blocking | An uploaded file belongs to another model. | Wrong file: never "fix" by changing pages. |
| `repost_within_threshold` | blocking, warning with repost | The file went out on the page (`postRef`) or a live publication has it (`publicationId`) closer than the page's threshold (`detail.thresholdDays`). | Pick another file or time; repost only if asked. |
| `posted_before` | info | It went out before, outside the threshold (`at`, `postRef`). | Nothing; say so in your report. |
| `price_range_not_set` | blocking | Paid post on a page with no price range. | The owner sets the range; report it. |
| `price_out_of_range` | blocking | `detail.priceMills` outside `minMills`..`maxMills`. | Use the price the task gives, inside the range. |
| `paid_post_off_on_onlyfans` | blocking | Paid posts on OnlyFans are off for now. | Do not draft them. |
| `onlyfans_publishing_off` | blocking | Hub sends no posts to OnlyFans now: `detail.lock` says why (`onlyfans_posts_off`, `publishing_off` — a switch; `key_scope_no_posts`, `key_scope_no_uploads` — the OnlyFansAPI key's scope). | Stop: do not draft the rest of the pack. Tell the owner the lock; only the owner opens it. |
| `volume_high` | warning | The day holds twice the page's usual posts or more (`detail.dayCount`, `usualPerDay`). | Spread the posts or say why. |
| `daily_limit_exceeded` | blocking | Past the page's hard daily limit. | Another day. |
| `wall_not_on_page`, `wall_default_unknown` | blocking | A Fansly wall the page lacks, or no wall named and no default known. | Name a wall of the page. |
| `tier_not_on_page` | blocking | A Fansly tier the page lacks. | Fix the tier. |

Statuses after you: `draft` → a person approves → `approved` → Hub puts it on
the platform's schedule at once, however far ahead its time (five posts of a
page in a row, the next five 10 minutes later: `submitting`, `scheduled`,
`processing`) → `published`;
or `not_published`, `rejected` (the platform refused), `unknown` (the answer was
lost: a person checks the wall; for a vault album, Hub does not know whether
Fansly applied its last step — the album made, the files added: do not send it
again or retry, tell the owner), `missed` (its time passed before Hub
sent it; `statusReason` says what held it),
`withdrawn` (taken off the schedule), `cancelled` (by a person before sending).

**Waiting until approved posts are on the schedule** (`hub publication-wait`).
Never say a post is «в отложке» on the approval alone: say it once this
command says so. `hub publication-wait --items 149,150,151 --fail-on-partial`
(`id` or `id:revision`, the approved revision you saw; up to 200) reads each
with `publication-get` — at once, then the pending ones every 30 s
(`--poll-seconds` 15–120; each read at most 20 s) — and prints one compact
document: the ids `scheduled` (on the platform's schedule: its approved
revision, the platform's post id, more than 5 minutes ahead) and `dueNow` (out
or going out now: `published`, `processing`, or `scheduled` within 5 minutes —
OnlyFans' «now» mode), `problems[]` (`id`, `page`, `publishAt`, `status`,
`reason`: `draft`, `rejected`, `missed`, `unknown`, `not_published`,
`withdrawn`, `cancelled`, `revision_changed`, `missing_platform_ref`,
`withdrawing`, `withdraw_rejected` — the platform refused to take it off, it
stays in the schedule —, `waits_for_time` — a story or a vault album approved
for later: Hub sends those at their time, so pass only wall posts —, `locked`
— an OnlyFans post the owner's lock holds, `why` names it (`held:
onlyfans_posts_off`, `held: page_publishing_off`, …): waiting and approving
again do not help, tell the owner —, `not_found`), `pending[]` (`approved` or
`submitting`, with `quietSeconds` and `why`: its status reason, e.g. `held:
post_credits_day_spent` — the next UTC day —, or `unconfirmed`), then
`conclusion`, and last `counts` and `outcome` (a reader of the answer's tail
still sees them). It stops when nothing is pending (`scheduled` or
`problems`), when every page with pending posts is `stalled` (none of its posts
moved — status, its change, events — for `--stall-seconds`, 20 minutes by
default, 35 at least while one is `submitting`: a Fansly page whose publishing
is off or stopped waits there; a post never read counts as quiet since the start), at
`--max-wait-seconds` (`timed_out`; no new read starts past it; left out — from
the busiest page's posts as each is first read, one to four hours), or with Hub
unreachable (`hub_unreachable`, exit 4, the last known state printed: five
rounds no read answered, or the limit reached without one answer). After more
than one round, unless Hub is unreachable, it reads every post it classified
once more (a post taken off meanwhile, an unknown one settled, a withdrawal
ended), a failed read up to five times: a post it still cannot confirm is never
reported as it was — it is `pending` with `why: "unconfirmed"` (blocker
`publication:<id>:unconfirmed`), and a wait that would have ended well ends
`hub_unreachable` (exit 4). `--once`: one round, where each stands now. With
`--fail-on-partial` every problem and pending post is a blocker
(`publication:<id>:<reason>`): exit 3; all on the schedule or out — exit 0.
Exit 4 with `data.outcome: "hub_unreachable"` is Hub not answering: read again
later; exit 4 without `data` (an `error`: the key refused, a bad flag, an
answer outside the contract) is not fixed by running it again. Progress lines
go to stderr. A wait cut short is safe to run again: it only reads.

A vault album's outcome, both platforms:

| Outcome | Status | Do |
|---|---|---|
| Out | `published`, no reason | Nothing: Hub read the album back, every file in place (ready), the order shown before «да». |
| Out, not whole | `published` with `files_failed` / `files_unknown` / `files_too_big` / `files_not_tried` | Name every file. Refused: a re-send pays only for them. Unknown: Hub waits for the late result itself and a re-send takes the file without paying; uploading it anew only after a person looked at the vault and agreed to the price. Too big: by hand, they land on top. |
| Not confirmed | `unknown` | Resend nothing; tell the owner, who checks the album on the page. |
| Refused | `rejected` | Name the reason; what landed stays in the vault, a re-send does not pay for it. |
| Not sent | `missed`, `not_sent:…` | Name the reason (switch, key, ceiling, balance, `album_title_ambiguous`); the ceiling and the balance are the owner's. |
| Back to draft | `draft`, `album_over_daily_credits` | Split the pack, or ask the owner to raise the ceiling. |

## Taking a post off the schedule or the wall (`hub publication-withdraw`, `hub post-withdraw`, `hub post-delete`, `hub publication-queue`)

With `withdraw:publications` (the owner grants it per key) you take a post of
your pages off the platform's schedule at any time, without asking — any Hub
post there, whoever drafted or approved it, and, by the platform's post id,
one put in the schedule by hand (owner 2026-11-11). A Hub post's withdrawal is
the owner's own «Снять»: the same checks, the same refusals, one cancel per
post.

With `delete:posts` (granted separately) you delete a post that already went
out — **only when the owner said «да» to deleting that very post**. Hub does
not check his word: you hold it, and you write it into `--reason`. Without it,
never: tell the owner and wait. Not yours either way: taking a whole page's
schedule off at once.

**The page's schedule.** `hub publication-queue --page-label <page>`
(`GET /api/v1/agent/pages/<page>/publication-queue`; needs
`write:publication_drafts` or `withdraw:publications`) is the platform's own
schedule as Hub last read it: `readAt`, `complete` and `incompleteReasons` (an
incomplete read proves nothing about a post being absent), `stale` (older than
twice its cadence, or never read), `postsPerDay`, and `entries` — `postRef`,
`publishAt`, the caption's head, `mediaCount`, and `publicationId`: Hub's
publication, or `null` for a post put there by hand. `--refresh` first asks for
a fresh read (`POST …/publication-queue/refresh`, the owner's «Обновить»); the
answer is still the last read, so ask again in a minute or two and look for a
`readAt` after the time it names. On OnlyFans each read spends OnlyFansAPI
credits: refresh when you need it, never in a loop.

### How to stop a post

Which command, by where the post is:

| The post | Command |
|---|---|
| Your own draft, not handed to the platform yet (`draft`, `approved`) | `hub publication-cancel --id <id>` |
| A Hub post in the schedule (`scheduled`) | `hub publication-withdraw --id <id>` (or `post-withdraw` with its `platformPostRef`: the same withdrawal) |
| Any post in the schedule — one put there by hand too (`publicationId: null` in the queue) | `hub post-withdraw --page-label <page> --post-ref <postRef>` |
| A published post (out on the wall) | `hub post-delete --page-label <page> --post-ref <postRef> --reason "…"` — only on the owner's «да» for that very post |

1. **Find it.** `hub publication-list --page-label <page>` (with
   `write:publication_drafts`) or `hub publication-queue --page-label <page>`;
   `hub publication-get --id <id>` says its `status`.
2. **Not handed to the platform yet** (`draft`, `approved`): `hub
   publication-cancel --id <id>` — only a publication your key drafted. One
   someone else drafted and a person approved, still `approved`, is neither a
   cancel nor a withdrawal for you (the withdrawal answers `status_approved`):
   tell the owner.
3. **Handed** (`scheduled`): `hub publication-withdraw --id <id>`
   (`POST /api/v1/agent/publications/<id>/withdraw`). The answer is `{results:
   [{id, outcome, reason, publication}]}`:
   - **Fansly** answers `accepted`: Hub queued one cancel on the page's engine.
     It goes only once a fresh read of the schedule still shows the post, never
     closer than 15 minutes to its time, and Hub reads the schedule again after
     Fansly's answer. Within minutes the post's status says how it ended
     (`hub publication-get --id <id>`): `withdrawn` (reason
     `withdrawn_cancel_acknowledged`: Fansly's answer to the cancel listed this
     very post as taken off and the read after it no longer lists it),
     `unknown` (below), or still `scheduled` with `withdrawal.state: rejected` —
     Fansly said no, the post stays in the schedule: tell the owner.
   - **OnlyFans** answers the outcome at once: Hub reads the schedule whole
     before (it must show the post), sends one delete, and reads it again.
     `withdrawn` — gone from a complete read; `unknown` (below); `rejected` —
     OnlyFans said no, the post stays scheduled; `not_sent` — the command never
     left, you may ask again.
   - `refused` — Hub sent nothing; `reason` says why:

| Reason | Means | Do |
|---|---|---|
| `status_draft`, `status_approved` | Not handed to the platform yet. | Cancel it if your key drafted it; otherwise tell the owner. |
| `status_published` | It already went out. | Only on the owner's «да» for this post: `post-delete` (with `delete:posts`); otherwise tell him. |
| `status_withdrawn`, `status_cancelled`, `status_not_published`, … | It is not in the schedule (already off, or never went). | Nothing. |
| `status_unknown` | Hub does not know whether it is there. | Tell the owner; do not ask again. |
| `story_has_no_schedule` | A story goes out at once; it has no schedule. | Nothing to withdraw. |
| `no_platform_ref` | Hub does not know the platform's post. | Tell the owner. |
| `too_close_to_publish_time` | Less than 15 minutes before its time: Hub never races the platform. | Tell the owner at once: only a person, on the platform, can still try. |
| `publishing_stopped_schedule_stays` | The page is stopped (a lost login, a platform check, 401/403/429): nothing may be sent for it; the schedule stays. | Tell the owner. |
| `withdraw_in_progress` | A cancel of this post is already queued or being sent. | Wait; follow it with `publication-get`. |
| `withdraw_already_sent`, `withdraw_already_recorded` | A cancel already went (answered, refused by the platform, or lost). Hub never sends one twice. | Follow its status; if it is still scheduled, tell the owner. |
| `route_unverified` | Hub may not send this request to Fansly. | Tell the owner. |
| OnlyFans `schedule_incomplete:…`, `schedule_read_failed:…`, `not_in_schedule`, `schedule_ambiguous`, `not_prepared: …` | The read before could not show the post exactly once, or the command could not be prepared. | Tell the owner. |
| any other (Fansly) | The page's guard said no before anything was written. | Tell the owner. |

**`unknown` after a withdrawal: the post is NOT taken off as far as you know.**
Hub does not know whether it left the schedule — it may still go out at its
time. Do not report it as withdrawn and do not treat the job as done:

1. Read the page's schedule: `hub publication-queue --page-label <page>
   --refresh`, then again in a minute or two until `readAt` is after your
   refresh. Note whether the post (`postRef` = the publication's
   `platformPostRef`) is still listed; an absence is a hint, not proof.
2. Tell the owner at once: which post, why it had to come off, its time, the
   `statusReason`, and what the read showed. He checks the platform and takes
   it off by hand if it is still there.
3. Never withdraw it again (Hub refuses: one cancel per post), and never draft
   it again.

The reasons: `withdraw_unconfirmed_incomplete` (Fansly answered, the read after
no longer lists the post, but Fansly's answer did not name it as taken off and
Hub cannot prove the list is the whole schedule), `withdraw_still_in_schedule`
(the read after still shows it), `withdraw_unconfirmed_read_failed` (no read
after in 30 minutes), `withdraw_unconfirmed_time_passed` (its time passed
before the read), `withdraw_<code>` (the answer was lost).

**A replacement draft is not a fix.** When the owner answers an `unknown`
publication with «не вышло» (`did_not_go_out`), Hub closes it as
`not_published` and creates a new draft of the same post, linked to it
(`previousPublicationId`); a confirmed `withdrawn` one may be replaced the same
way. For a post taken off for cause (wrong content, a fan's paid custom, the
owner's stop), that replacement carries the very same text and files: never
approve it, never edit it into shape and approve it, and say so to the owner
when it shows up in `publication-list` — only he decides whether it goes out
again.

A publication that is not on your pages answers 404, exactly as one that does
not exist; a key without `withdraw:publications` is 403
`agent_capability_missing`.

### Any post by its id: `hub post-withdraw`, `hub post-delete`

Both name the page and the platform's post id: `--post-ref` is the `postRef`
of the post's entry in `hub publication-queue` (a scheduled post) or of the
post in the `posts` dataset (a published one), digits only. A page that is not
yours is 404, as one that does not exist; a key without the capability is 403
`agent_capability_missing`. The answer (`POST /api/v1/agent/pages/<page>/posts/<postRef>/withdraw`
or `…/delete`) is one object: `outcome`, `reason`, `repeat`, `publicationId`
(the Hub publication the post is, or null for one placed by hand),
`publication`, `command` (the command Hub holds for the post: its `state`),
`check` (what a person checks when it is unknown) and, for a deletion,
`dailyLimit` (`limit`, `used` over the last 24 hours).

**One command per post.** Hub keeps ONE command per post and action, whichever
route asked for it (your post route, the publication's, the owner's). Asking
again sends nothing: it answers `repeat: true` and where that command stands —
so asking again is how you follow it. After `unknown` Hub never sends it again;
it only reads (the schedule, or the post by its id) to see whether it is gone.

**`post-withdraw`** (`withdraw:publications`) takes a post off the schedule —
never deletes one. Hub must have seen it waiting in ITS OWN read of the page's
schedule, at most an hour old: refresh first (`hub publication-queue
--page-label <page> --refresh`, then again until `readAt` is after your
refresh), then withdraw. A Hub post goes through its publication's withdrawal
(as `publication-withdraw`, its outcome there). Otherwise:

- **Fansly** answers `accepted`: one cancel is queued on the page's engine; it
  goes only once a read of the schedule taken after it still shows the post,
  never closer than 15 minutes to its time. Ask again in a minute or two:
  `withdrawn` (Fansly's answer named the post as taken off and the read after
  no longer lists it), `unknown` (below), `rejected` (Fansly said no: it stays
  scheduled — tell the owner), or still `accepted` while the read is pending.
- **OnlyFans** answers at once: Hub reads the post's day of the schedule whole
  (it must show the post exactly once), sends one delete as the key's owner;
  `withdrawn` — OnlyFans confirmed it; `rejected`; `unknown`; `not_sent` — it
  never left, ask again.

**`post-delete`** (`delete:posts`) deletes a published post, only on the
owner's «да» for that very post. `--reason` (3–300 characters) says why and
whose «да», e.g. «Дима 11.11: удалить, нарезка из кастома»: it goes to the
owner's audit with your key, the page and the post. Hub deletes only a post it
has among the page's own posts, never one still in the schedule (that is
`post-withdraw`), and a Fansly Hub post through the owner's own deletion.
**Daily ceiling:** a key deletes at most `dailyLimit.limit` posts over a rolling
24 hours (the owner's setting, 10 by default); each slot is taken before the
command goes and is not given back when the outcome is unknown. At the ceiling
Hub refuses `daily_delete_limit_reached`: tell the owner, never try to get
around it. A ceiling of 0 is the owner's off switch: every new deletion is
refused `agent_post_delete_off` and nothing is sent (asking again about a
deletion that already went still answers where it stands).

- **Fansly** answers `accepted`; ask again in a minute or two: `deleted` (a read
  of the post by its id after Fansly's answer lists nothing), `unknown`,
  `rejected`.
- **OnlyFans** answers at once: `deleted` (OnlyFans confirmed the delete),
  `rejected`, `unknown`, `not_sent`.

**`unknown` is not done.** Hub does not know whether the platform did it, and
will not send it again. Do not report it as withdrawn or deleted: tell the
owner at once — which post, why, `reason`, and `check` (what he looks at on
the platform).

`refused` — Hub sent nothing; `reason` says why:

| Reason | Means | Do |
|---|---|---|
| `schedule_not_read_refresh_first`, `schedule_stale_refresh_first` | Hub has no read of the page's schedule, or none in the last hour. | Refresh the queue, wait for a `readAt` after it, ask again. |
| `not_in_schedule`, `schedule_ambiguous` | Hub's read does not show the post waiting (exactly once). | Check `--post-ref` against the queue; if it went out, it is a delete. |
| `publish_time_unknown`, `too_close_to_publish_time` | Its time is unknown, or less than 15 minutes away. | Tell the owner at once: only a person, on the platform, can still try. |
| `post_not_seen_on_page` | Hub does not have this post among the page's own posts. | Check the page and the id; Hub never deletes a post it has not seen there. |
| `post_in_schedule_use_withdraw` | The post is still in the schedule. | `post-withdraw` it. |
| `daily_delete_limit_reached` | The key's deletions of the last 24 hours reached the ceiling. | Tell the owner. |
| `agent_post_delete_off` | The owner turned agents' deletions off (the ceiling is 0). | Tell the owner; delete nothing. |
| `onlyfans_publication_delete_not_in_hub` | An OnlyFans Hub post: Hub has no deletion of it. | Tell the owner; he deletes it by hand. |
| `publishing_stopped`, `publishing_stopped_schedule_stays` | The page is stopped (a lost login, a platform check, 401/403/429): nothing may be sent for it. | Tell the owner. |
| `route_unverified` | Hub may not send this request to Fansly. | Tell the owner. |
| `status_…`, `withdraw_…`, `delete_…`, OnlyFans `schedule_…`, `not_prepared: …` | A Hub post's own refusal (the table above), or the read before the send could not show the post. | As above; otherwise tell the owner. |

## Changing a Fansly page's face (`hub page-change`)

A key with `write:page_changes` prepares a change of a granted Fansly page's face; with `approve:page_changes` it
approves it, as the owner's button does. Hub writes it on Fansly through the page's own browser, one request at a
time, reading the page right before and right after each write. Only where the owner turned the page's management on
(`page_manage_off` otherwise) and while the global switch is on.

- `hub page-change state <page>` — what Hub knows of the page (name, bio, tags, automated messages, tiers, walls,
  pins, with when each was read), its switches, writes of the last 24 hours against the day's limit, open sets.
- `hub page-change prepare <page> --reason "…" (--json '[…]' | --file f.json | --display-name … | --bio-file … |
  --tags "a,b")` — name the state WANTED, never a request: a whole set of tags, a whole order of tiers or walls, the
  pins of a wall top first, an automated message by its id (or a new one, created off and switched on by its own
  edit). Nothing is sent. The answer is the set with its diff, warnings, steps and `setSha256`.
- `hub page-change show <page> <set>` — the diff again; `approve <page> <set> --sha <setSha256> --reason "…"` — as
  shown; another sha is `409 set_changed`.
- `discard`, `resolve <page> <set> --change <id> --outcome applied|not_applied` (an `unknown` or `held` change: what
  the page shows now decides), `undo <page> <set>` (a new draft set back to what was before; a new rule is switched
  off, a new wall hidden — never deleted).

Rules:
- Texts fans read — automated messages (welcomes go to real fans at once), the bio, tiers' words — are approved only
  after the owner's «да» in the chat for that very diff. Tags, walls, orders and pins: the owner's word for the plan.
- The model's forbidden words refuse a change (`forbidden_word`), an undo's too. Never prices, plans, promotions,
  deletions, the username, the avatar or a published post: not in v1.
- `stale` means the page changed by another hand since the prepare: read `state` again and prepare anew. `unknown`
  means a write may have gone without an answer: never prepare the same change again before it is resolved.

## Looking at the page's media (`hub media-look`, `hub media-look-get`)

With `look:media` (the owner grants it per key) you see **frames** of a file of
your page's own posts: small pictures, at most 512 px on either side, each a
JPEG without metadata. Hub pulls ONE image through the page's own session, at
the page's pace, and cuts it; you never get the file, a link or a list of the
platform's copies (owner 2026-11-11). Use it before you draft, approve or keep a
post whose content you have not seen — a clip may be a cut from a fan's paid
custom.

**What can be looked at (Fansly only; an OnlyFans page is 409
`media_look_fansly_only`):**

- **A post waiting in the platform's schedule** — a Hub publication in status
  `scheduled`, or a post put there by hand (its `postRef` from `hub
  publication-queue`). Hub already holds its image's link from its own read of
  the schedule: **one request** (the image).
- **A published post** — a Hub publication in status `published`, or a post Hub
  has among the page's own posts (its `postRef` from the `posts` dataset). The
  page's engine first reads the post by its id, then fetches the image: **two
  requests, still one look.** A post Hub has not seen on this page — in its
  schedule or on its wall — is 409 `media_look_post_not_seen` (another page's
  post too).
- **A file of the page's own vault** (`--media-ref`, the `mediaRef` of the
  `raw_media` / `vault_media` datasets): the engine reads the vault page that
  starts at the file, then fetches the image — **two requests, one look.** Only
  a file of the page's own account that Hub has in the page's media (else 409
  `media_look_media_not_seen`) and in an album of its vault as Hub last walked
  it (else 409 `media_look_not_in_vault`: look at it through a post).

```
hub media-look --page-label lilly-1 --publication-id 812 --out ./looks
hub media-look --page-label lilly-1 --post-ref 976348790736838656 --index 1 --out ./looks
hub media-look --page-label lilly-1 --media-ref 975814443797590016 --out ./looks
hub media-look --page-label lilly-1 --publication-id 812 --cover
hub media-look-get --page-label lilly-1 --look-id 37 --out ./looks
```

`--index` is which of the post's files (0-based; an album's files in its order,
a poll or a goal is not a file); a vault file has none. With `--out DIR` the
frames are written as `DIR/<page>/<publication-N or post-REF>[-<index>]/f000_t00000ms.jpg`
(a vault file: `DIR/<page>/media-REF/…`; a cover or a photo: `f000.jpg`) and the
printed answer names their `path` instead of the base64; without it each frame's
`jpegBase64` is in the answer (a whole sheet is about 1–2 MB). `--no-frames`
prints the facts alone.

**The answer** (`POST /api/v1/agent/pages/<page>/media-looks`, body: exactly
one of `publicationId`, `postRef`, `mediaRef`; `index`, `cover`, `fresh`,
`frames: "inline" | "none"`): `lookId`, `status` (`ready`, `queued`,
`failed`), `failure`, `target` (`publicationId`, `postRef`, `index`, `mediaRef`
— the file, once the read named it), `source` (`schedule_read`, `post_read`,
`vault_read`), `requestsSent`, `media` (`type` `video` or `image`, null until
the read named the file; `durationMs`), `coverage`, `frameIntervalMs`,
`coverageNote`, `frames` (`index`, `atMs`, `width`, `height`, `jpegBase64`),
`cached`, `budget` (`usedToday`, `limit`).

**What the frames show — read `coverage` before you conclude anything:**

| `coverage` | What you see | What you do NOT see |
|---|---|---|
| `per_second` | A video: one frame per second (the platform's own thumbnails), `atMs` each. | Everything between two frames. |
| `sampled` | A video: frames evenly spaced, `frameIntervalMs` apart (a long video: about 120 frames). | Everything between two frames — seconds of it. |
| `cover_only` | A video's cover: one picture the platform chose (`--cover`, or no thumbnails). | The video. |
| `whole_image` | A photo, all of it, downscaled. | Detail finer than 512 px. |
| `first_frame` | An animated image's first frame. | The rest of it. |

Frames are a sample, never the video. **"Not visible in the frames" is not
"checked".** When something matters (a fan's custom, a face, a logo), say what
the coverage was — "in 7 frames, one per second, I see no…" — and tell the
owner when a sample cannot settle it.

**Cost and limits.** A look of a scheduled post sends one request of the page
to Fansly (the image), a look of a published post or a vault file two (the read,
then the image) — at the page's pace, and `requestsSent` says how many left. A
page has a daily limit (`budget.limit`, the owner's setting, UTC day) of looks
that sent a request — a two-request look is one look — and one look in flight at
a time, its read and its image together (409 `media_look_in_flight` names it:
read it, then ask again). A look of the same
file taken in the last 7 days answers `cached: true` and costs nothing; `--fresh`
looks again and costs one. 429 `media_look_daily_limit`: the day's looks are
used up — tell the owner if it cannot wait. 503 `media_look_off`: the owner
switched looks off. A failed look is never retried by Hub: ask again yourself if
it makes sense (it counts when a request left).

**`queued`.** The page's engine answers within seconds when it is free; when it
is busy the answer is `queued` with its `lookId`. `hub media-look` reads it again
for up to `--wait` seconds (default 60); after that,
`hub media-look-get --page-label <page> --look-id <id>`
(`GET /api/v1/agent/pages/<page>/media-looks/<id>`) finishes it.

**Failures** (`failure`, the look ends without frames): `fetch_http_<status>`
(the platform refused the image: its link may have expired — for a scheduled
post wait for the next read of the schedule, `hub publication-queue --refresh`;
for the others ask again, a new read gets a new link), `resolve_<class>` (the
read of the post or the vault page did not answer: `resolve_auth`,
`resolve_rate_limit`, `resolve_network`, …), `post_not_in_read` /
`media_not_in_read` / `attachment_not_found` (the read did not carry the post
or the file), `foreign_media` (the read names the file under another account),
`source_not_in_memory` (Hub read the answer back after a restart, without its
links: ask again), `fetch_timeout`,
`fetch_transport`, `fetch_too_large`, `fetch_not_an_image`,
`sprite_geometry_mismatch` (the thumbnail sheet was not what its facts said; the
next look of that file takes the cover), `source_expired` (the image came but
nobody read the look within 15 minutes), `frames_expired` (older than 7 days:
look again), `engine_not_live`. Refusals before anything is sent are 409s:
`media_look_post_not_seen`, `media_look_media_not_seen`, `media_look_not_in_vault`,
`media_look_publication_status` (a publication neither scheduled nor published),
`media_look_not_in_schedule` (a scheduled publication's post the schedule's read
does not show), `media_look_attachment_not_found` (no file at that index),
`media_look_media_not_in_read`, `media_look_foreign_media` (not the page's own
file — a fan's media is never looked at), `media_look_no_image_variant`,
`media_look_source_expired`.

A page outside your key, and a look or publication of another page, answers 404;
a key without `look:media` is 403 `agent_capability_missing`.

## A fan's badges: FBuddy's gem and Fansly's blue card (`fan_memberships`)

Chatters see two badges beside a Fansly fan's name, and you can read both in
the `fan_memberships` dataset (it needs `read:datasets` and `read:money`):

- `fbuddyTier`: FBuddy's gem, the fan's spend summed over EVERY creator who
  shares spend with FBuddy, not only ours: `basic` ($0, spent nowhere), `bronze`
  (up to $100), `silver` (up to $1 000), `gold` (up to $3 000), `platinum`
  (above). `none`: FBuddy answered and has no tier for the fan.
- `recentSpender`: Fansly's own «Recent Spender» mark, the blue card: the fan
  paid on Fansly lately (`true`) or not (`false`).
- `fbuddyTierCheckedAt`, `recentSpenderCheckedAt`: when a browser last
  confirmed the value. An unchanged value moves it at most once a day.

**`null` is «nobody has looked», never «no badge».** Hub cannot ask FBuddy or
read the mark itself: the badges reach it from the chatters' browsers (ChatGoose
passes on what its boards read: «Онлайн», «Новые», Spenders, «Рассылка»,
from 2026-11-12). So only the fans those boards showed have them, and a count
over the page is a count over the fans read so far: always say how many of the
group have a badge at all. A badge is the fan's, not the page's: read through
one page, it stands on every Fansly page the fan is on. OnlyFans rows have
none.

The same row carries `lifetimeSpendMills`, THIS page's money from the fan (the
creator's net, mills: 1000 = $1), so «who left more here: fans with only the card or fans with a
bronze gem» is one walk of the page's payers:

```
hub dataset --page-label ari-1 --dataset fan_memberships \
  --from 2020-01-01T00:00:00Z --to 2027-01-01T00:00:00Z \
  --filter lifetimeSpendMills:gt:0 \
  --sort lifetimeSpendMills:desc --limit 200
```

Follow `delivery.nextCursor` to the end, then group by `fbuddyTier` and
`recentSpender` yourself and report three numbers per group: fans, their sum,
and how many payers had no badge read (`fbuddyTier` null). One fan:
`--filter platformUserId:eq:<id>`. The window is the fan's `lastSeenAt` on the
page, so a wide one takes everybody.

## Fan queues for chatters (`hub queue-*`)

A fan queue is the fans of one page gathered on someone's word and handed out
to the page's chatters in ChatGoose, a portion of up to 10 at a time; a chatter
writes each one (or, in a template queue, sends a portion of 10 with one click).
**You turn a person's words into a rule, show what Hub understood, and create
the queue only after that person's «да».** Your key needs `write:fan_queues`
(the owner grants it per key); without it every `queue-*` command is a 403.
Hub sends nothing to a fan; the chatter does, from the extension.

Who may ask: anyone of the team, for the team or for themselves (the owner,
2026-10-28). Every write names `--requested-by`, the Hub username of the person
who asked; Hub checks that they have the page. A queue is changed only by its
asker, the owner or a team lead. Map the Telegram person to their Hub username;
when you cannot, ask, never guess.

The path of one queue:

1. **Words → rule.** The rule is JSON (`--rule '{…}'` or `--file`), every field
   optional, all of them together:
   - `audience`: `followers` (Fansly), `subscribers`, `expired`, `any`;
   - `fanWrote`: `never` | `ever`; `fanLastMessage`: `{olderThanDays, withinDays}`;
   - `pagePersonal`: `never` | `{olderThanDays, withinDays}`: our last
     personal message (a mass message is none);
   - `lifetimeSpend`, `spend30d`, `otherPagesSpend`: `{min, max}` in dollars
     (`max: 0` = never paid; `otherPagesSpend` = the model's other pages);
   - `lastPurchase`, `followed`, `subscribed`: `{olderThanDays, withinDays}`;
   - `subscriptionEnds: {withinDays}`, `autoRenew: false`;
   - `seen`: `{withinDays}` or `{notWithinDays}` (the platform saw the fan);
   - `markers`: `{include, exclude}`, text in the page's name for the fan or
     its notes (by default 💩 and «бомж» are left out);
   - `order`: `spend` (default), `seen`, `followed_new`, `followed_old`,
     `fan_message`, `random`; `limit`.
   Examples: «ни разу не писал» → `fanWrote: never`; «живые» → `seen:
   {withinDays: 7}`; «платили и пропали» → `lifetimeSpend: {min: 20},
   lastPurchase: {olderThanDays: 30}, fanLastMessage: {olderThanDays: 30}`;
   «без спендеров других страниц» → `otherPagesSpend: {max: 0}`. A group the
   rule cannot say goes as a list: `{"fans": [{"ref": "<id or username>", "why": "…"}]}`.
   A list may also carry, per fan, the message to send as it is: `"text": "…"`
   (up to 2000 characters, line breaks kept). `why` stays the short note on the
   card (300); `text` is what the chatter's extension puts in the message box,
   and the chatter can edit it before sending (scenario `own`).
2. **Preview.** `hub queue-preview --page-label lora-1 --rule '{…}'
   --daily-limit 150`. Show the person, in your words: `ruleText` (Hub's own
   words for the rule), `count`, `excluded` (unreachable, «Не предлагать», already
   in another open queue, marks, not found, over the limit), 3-5 `samples` with
   their `why`, `daysAtLimit`, and `historyIncomplete` when it is large («ни разу
   не писал» is Hub's word for those). Ask «Запускаю?».
3. **Create, after «да».** `hub queue-create --page-label lora-1 --file
   queue.json --requested-by <username> --idempotency-key <key>` with
   `name`, `goal` (what the chatter reads), `rule` or `fans`, `scenario`
   (`action`: `auto` | `hi` | `ping` | `reply` | `template` | `own`;
   `template` takes `templates: "a" | "b"` (the team guide) or `texts`;
   `sendMode: "batch"` sends a portion with one click, templates only;
   `chatterDecides: true` leaves a live conversation to the chatter: the 48
   hours after the page's personal message do not hold a fan back, and one who
   wrote or was written to since he was queued stays),
   `kind` (`campaign`, or `standing`: refilled from its rule once a day),
   `distribution` (`pool`, or `people` with `people` / `split`), `perPerson`
   (a person's portion per day), `dailyLimit` (the page's sends per day),
   `endsAt`. A chatter's queue for themselves: `distribution: people`,
   `people: [them]`. A fan already in an open queue of the page is left out.
4. **Change and read.** `hub queue-list` (today's sends by person, what is
   left, `daysLeft`), `hub queue-show --id <id>` (results: sent, answered within
   72 hours, bought within 7 days, spent within 30 days, by person; skips and
   drops by reason; fresh windows are still counting), `hub queue-edit --id <id>
   --requested-by <username> --status paused|active|done`, `--per-person`,
   `--daily-limit`, `--add-person`, `--move-from <username> --move-to <username>|pool`,
   `hub queue-add --id <id> --rule '{…}'` (more fans, already queued ones left out).
   To revise the person's approved drafts in an `own` queue, use `hub queue-edit --id <id>
   --requested-by <username> --file edits.json` with
   `{"replaceDrafts":[{"fanRef":"123","expectedText":"old message","expectedWhy":null,"text":"new message"}]}`.
   Use the platform ID and the exact previous text and note. An optional `why` changes the
   separate note. If any item is missing, has changed or is no longer pending, the entire
   batch fails with 409. Recheck before retrying. This edits drafts only and sends nothing.

What Hub does at each take, so you can explain it: a fan who wrote, bought or
was written to personally since he was queued leaves the queue; one another
chatter is talking to waits 15 minutes; one the page wrote to within 48 hours,
or sent to from «Онлайн» or a queue within 21 days without an answer, waits.

## The CLI

```
hub <command> [flags]
```

### Running it

The CLI is not published; it lives in the hub checkout and runs from source. Two
invocations work on a fresh clone with no extra setup, and both behave the same
from any working directory:

```
# call the bin directly, from anywhere:
node <checkout>/packages/hub-agent-cli/bin/hub.mjs <command>

# or, from inside the checkout:
pnpm hub <command>
```

For a bare `hub` on your PATH, link it once yourself. pnpm does not put a sibling
workspace package's bin in the root `node_modules/.bin`, so nothing does this for
you:

```
ln -s <checkout>/packages/hub-agent-cli/bin/hub.mjs ~/.local/bin/hub
```

On the agency's operator machine the bare `hub` is deliberately NOT a link into
a dev checkout. The CLI validates every response against the contract compiled
into it, strictly, so it must match the DEPLOYED revision, and a checkout is
routinely ahead of or behind production and fails at `capabilities`. The link
points instead at a production-pinned copy, `~/.local/share/hub-agent-cli-prod`
(a `git archive` of exactly the deployed commit, `.source-revision` inside; never
a worktree, since worktree cleanup has deleted one mid-audit).
`scripts/deploy-production.sh` rebuilds that copy at the end of every verified
deploy; `scripts/rebuild-hub-cli-prod.sh <revision>` does the same by hand, and
switches the link only after the new CLI answers `capabilities` with the contract
hash that revision compiles to. After the switch it removes the older copies,
keeping the new one, the previous one (the rollback) and any touched in the last
hour; `HUB_CLI_PROD_KEEP` (default 2) keeps more. The running revision is the
`agency-hub.source-revision` label on the production image.

### A computer without the checkout

A content manager's own Claude has no checkout. Every release builds the CLI into
one file that needs only Node 22 or newer: `/hub-cli/hub.mjs`, with its SHA-256 in
`/hub-cli/hub.mjs.sha256`, public like the dashboard's own bundle and holding no
key. Download it to `~/.hub/hub.mjs`, copy the key and run
`pbpaste | node "$HOME/.hub/hub.mjs" setup` (Windows: `powershell -NoProfile
-Command Get-Clipboard | node "$HOME/.hub/hub.mjs" setup`; in a terminal, `setup`
alone asks for it without showing it): that checks the key against Hub, then
writes the credentials and the skill `hub-vault` for Claude (Fansly and OnlyFans
albums: the price question, several pages in one question, the outcomes); a
release that changes the skill rewrites an installed one on the next run. The key stays out of
the command line, the shell's history and the chat; `--key <key>` still works. Before every other
command this file compares itself with the release, replaces itself and runs again
when they differ, so it follows the contract; offline it runs as it is. Give such
a key `write:publication_drafts` and `approve:vault_albums` only:
`agent-keys:issue` on the server, or the dashboard.

### Configuration

Auth comes from `HUB_AGENT_KEY`, or from `HUB_AGENT_KEY=...` in
`~/.config/hub/credentials`. The base URL comes from `HUB_BASE_URL` and defaults
to production. The CLI run from a checkout stores nothing and creates nothing;
the one-file CLI writes the credentials and its skill only on `setup`, and
replaces itself with the release's copy before a command.

If you use the credentials file, `chmod 600` it. The CLI refuses to run when that
file is readable by anyone else, and tells you the command to fix it: the file
holds a live bearer token, and the CLI cannot repair a mode on a file it never
created.

Output is exactly one JSON document on stdout, every time, success or failure:

```json
{ "ok": true, "operation": "agentThreads", "exitCode": 0,
  "blockers": ["claim_not_declared"], "data": { } }
```

`blockers` is lifted out of the body on purpose: it is the exit code contract,
and an agent that reads nothing else must still see it. Note that this example
is an ordinary successful call, and `exitCode: 0` next to a non empty `blockers`
is the normal case, not an anomaly. `hub thread-availability` adds a `note`
beside `data`: one line saying what its answer means.

Exit codes. **`0` means the call succeeded, NOT that the answer is complete**:

- `0`: an answer came back. That is all it says. Without `--fail-on-partial` the
  CLI exits `0` even when `blockers` is NON EMPTY, and it is normally non empty
  because `claim_not_declared` fires on every call that declares no claim, so a bare
  `hub threads` exits 0 carrying a blocker. Completeness is read from the
  document, never from the exit code: `blockers`, `capture.planes[].captureFloor`,
  `capture.gaps[]` and `delivery.caveats[]`.
- `3`: an answer came back with a non empty `blockers` AND you passed
  `--fail-on-partial`. That flag is what turns a narrowed answer into a non zero
  exit; without it the same answer is a `0`. Use it in anything automated that
  must not treat a narrowed answer as a full one.
- `4`: no answer. Hub error, refusal, timeout, or a flag this CLI could not use.
  The document carries bounded error metadata: operation, status, code and a short
  message. It deliberately does NOT carry the response body, because a body that
  failed contract validation is exactly the material the schema refused to show
  you.

Global flags: `--base-url`, `--fail-on-partial`, `--pretty`, `--help`.
`hub` with no command, or `hub <command> --help`, prints the usage document
(itself JSON) listing every command and flag.

### Commands

| Command | What it answers |
|---|---|
| `hub capabilities` | What this deployment serves, what YOUR key may read, today's usage, the dataset catalog. Start here. |
| `hub shift-review` | «Разбор смены» of one shift on your pages and the shift audit's numbers from it (`--person` or `--user-id`, `--at`). Needs `read:team` and `read:money`; texts with `read:messages`. The doors by object: `agent-doors.md`. |
| `hub fan-watch` | Watched fans' new messages on your pages and when the page last wrote to them. Needs `read:messages`. |
| `hub sale-context` | Each sale's fan, the PPV it bought, what the purchase bought (`purchaseTarget`: the chat's PPV, a wall post, or unknown, below) and who wrote to the fan before it, for a shift report's check. Needs `read:team` and `read:money`. |
| `hub sale-chain` | From one sale (Hub's id, or `--page` and `--ref`), its chain of money: whose it is and why, the shift, the report of that day, the accrual and the payout as states, no pay sums. Needs `read:team` and `read:money`. |
| `hub sale decide\|cancel\|applied\|decisions` | «Чья продажа» «со слов»: record, cancel, mark taken into a post, list (`--open --md` is the memory file's list) the decisions about sales, in their one home. Writes need `write:shift_reports` with `--sender` and `--message`; see `agent-doors.md`, «Чья продажа» «со слов». |
| `hub sale ask\|answer\|close\|questions` | Questions about whose a sale is: ask the owner or the chatters, answer in words, close, list (`--open --md`). Writes need `write:shift_reports`. |
| `hub resolve` | A URL, slug, username or native id, turned into fan identities. Try this before concluding a fan does not exist. |
| `hub person` | One fan across every granted page: identity, memberships, threads, money, bounded post-tip attribution, subscriptions. |
| `hub timeline` | One fan's merged timeline across lanes (money, separate post-tip attribution, subscriptions, follows, message refs). |
| `hub threads` | Cross page DM thread inventory with per thread capture bounds. |
| `hub transcript` | The full transcript of ONE thread. Needs `read:messages`; every call is audited. `--around <instant>` reads the hours around one moment instead of `--from`/`--to`; `--compact` prints each message in a few fields (below). |
| `hub thread-availability` | Whether Fansly stopped serving ONE chat to its page: its open unavailability episode, or null (no open episode recorded, not proof that the chat is served). Needs `read:messages`. |
| `hub cross-spenders` | The fans of a page's audience who paid the model's other pages (or any you name) and never paid the page: whom its mass message should leave out. `--all` prints the whole set. Needs `read:datasets` and `read:money`. |
| `hub search` | Bounded full text search over the message archive. It does not paginate, by design. |
| `hub coverage` | The capture axis on its own: what was ever captured for a scope and window. |
| `hub observations` | Capture journal ENVELOPES (kind, source, timing, sizes). Never payload bodies. |
| `hub dataset` | A typed query over one registered dataset for one page. |
| `hub history-request` | File a history request: fans of one page and a depth; more than 1000 fans or several pages are split into one request per page and 1000 fans. Pages on the Fansly Sync Engine only; elsewhere 409 with the hydration fallback. |
| `hub history-request-batch` | COMPOSITE: history requests from a `pageLabel<TAB>fan` list, one per page and 1000 fans. |
| `hub history-status` | One history request: counts, reads, ETA, why it waits, a page of its fans. `--wait` (COMPOSITE) polls until it ends. |
| `hub history-cancel` | Cancel a history request; loaded messages stay. |
| `hub history-list` | History requests on your pages, newest first, from every requester. |
| `hub sync-status` | The Fansly Sync Engine's status of your pages: pause record, sends by class, queue by why it waits, holds. |
| `hub sync-why` | Why a page's engine work of one resource (and subject) is waiting. |
| `hub publication-media` | The page's files a draft can use, newest first: when each last went out on the page, the live publication that uses it, whether it would be a repeat. Needs `write:publication_drafts`. |
| `hub publication-create` | Draft a wall post or a vault album (a person approves it, or you with `approve:publications`). Body from `--file` and/or flags; `--idempotency-key` required. |
| `hub publication-approve` | Approve one draft of yours, only on the owner's «да» in the chat. Needs `approve:publications`, or `approve:vault_albums` for a vault album. |
| `hub publication-list` | The page's publications by publish time: status, findings, author. |
| `hub publication-get` | One publication: a draft's findings re-checked, the status journal. |
| `hub publication-wait` | COMPOSITE: wait until approved posts are on the platform's schedule (or out, or a problem); `--fail-on-partial` exits 3 on any problem or post still pending. |
| `hub publication-edit` | Replace a draft your key wrote with a whole new body; an approved one returns to draft. |
| `hub publication-targets` | The page's Fansly walls and tiers by name, no prices: what a draft's `--wall` and `--tier` name. |
| `hub publication-changes` | Your key's publications changed at or after `--since`, oldest change first: status, its reason, the platform's post or album. |
| `hub publication-cancel` | Cancel a publication your key drafted, before Hub hands it to the platform (draft or approved). |
| `hub publication-withdraw` | Take a Hub post of your pages off the platform's schedule (any Hub post, whoever drafted it), as the owner's «Снять». Needs `withdraw:publications`. |
| `hub post-withdraw` | Take any post of your page off the schedule by its id (`--post-ref`), one put there by hand too, once Hub's read of the schedule (≤ 1 h old) shows it. One command per post; asking again follows it. Needs `withdraw:publications`. |
| `hub post-delete` | Delete a published post of your page by its id, ONLY on the owner's «да» for that post (`--reason` with his word). Daily ceiling per key; one command per post. Needs `delete:posts`. |
| `hub publication-queue` | The page's own schedule on the platform as Hub last read it: Hub's posts and the ones put there by hand; `--refresh` asks for a fresh read first. Needs `write:publication_drafts` or `withdraw:publications`. |
| `hub media-look` | Frames (≤ 512 px) of a file of the page on Fansly — a post in its schedule or a published one (`--post-ref`, `--publication-id`), a file of its own vault (`--media-ref`): a video's sample or cover, a photo; `--out DIR` writes them as JPEGs. One request for a scheduled post, two for the others, one look. Reads a queued look again up to `--wait`. Needs `look:media`. |
| `hub media-look-get` | A media look by its id, finished now when the page's engine has answered; `--out DIR` as above. Needs `look:media`. |
| `hub publication-file-upload` | COMPOSITE: files from disk (bare paths) into Hub for a page's model: those Hub holds (by SHA-256) are not sent again, the others streamed whole, a lost network waited for; per file `media: "file:<id>"` for a draft. Progress on stderr. |
| `hub vault-album-rename` | Rename a Fansly vault album of your page (its own title) by its exact title now (`--album`) or id (`--album-id`) to `--title`; refused when the title names none or several, or the new title is taken. One command, never resent; `accepted` is followed with `vault-album-rename-get`. Needs `write:publication_drafts` and `approve:publications` or `approve:vault_albums`. |
| `hub vault-album-rename-get` | Where a vault album's rename stands, by its `--id` (`commandId`): accepted, renamed, unknown, rejected, not_sent. |
| `hub vault-album-remove` | Take cards (`--media-ref`, repeatable, up to 100) out of a Fansly vault album of your page (`--album` or `--album-id`), ONLY on the owner's «да»; their files stay in the vault. `--reason` required (the owner's audit). One command, never resent; `accepted` is followed with `vault-album-remove-get`. The rights of a rename. |
| `hub vault-album-remove-get` | Where a removal stands, by its `--id` (`commandId`): accepted, removed (Hub's read of the album shows none of the cards), unknown (`stillInAlbum`), rejected, not_sent. |
| `hub vault-album-delete` | Delete a Fansly vault album of your page (`--album` or `--album-id`), ONLY on the owner's «да»; its files stay in the vault. Refused while a Hub publication would fill it. `--reason` required (the owner's audit). One delete of an album ever; `accepted` is followed with `vault-album-delete-get`. The rights of a rename. |
| `hub vault-album-delete-get` | Where a delete stands, by its `--id` (`commandId`): accepted, deleted (the page's album list no longer has it), unknown, rejected, not_sent. |
| `hub vault-album-draft` | COMPOSITE: a Fansly or OnlyFans vault album draft from a pack's folder (a bare path), its files in name order, the first on top; again after a break it sends only what Hub lacks; `--dry-run` lists it and uploads nothing (OnlyFans: with Hub's price, the day's account, the album found / new / similar, the files by hand). OnlyFans needs `--max-credits`; `--album-ref` / `--new-album` answer a similar title. |
| `hub queue-preview` | How many fans a rule or a list puts in a fan queue, what it leaves out, the rule in Hub's words and a few fans. Nothing is written. Needs `write:fan_queues`. |
| `hub queue-create` | Create a fan queue, only after the «да» of the person who asked; `--requested-by` and `--idempotency-key` required. |
| `hub queue-list` | Your pages' fan queues: today's sends by person, what is left. |
| `hub queue-show` | One fan queue with its results by person, skips and drops. |
| `hub queue-edit` | Pause, resume, finish, limits, people, moving a person's fans; on the word of the asker, the owner or a team lead. |
| `hub queue-add` | Add fans to a fan queue by a rule or a list. |
| `hub report put <slug>` | Publish a page people read in the app from a markdown file (`--title`, `--section traffic\|team\|content\|system`, `--file`, `--valid-hours N`, `--team-leads`): `traffic` is the owner's «Трафик → Сводка», every page is in «Система → Отчёты агентов». The same slug again replaces the page. Needs `write:reports`. |
| `hub report list` | The published pages without their text: slug, title, version, when, by which key, stale or not. Needs `write:reports`. |
| `hub custom list` | Custom orders of your pages and of no known page: state, `overdueDays`, deadline, the parts ready in the current round (`partsDone`), open revisions, recorded messages, `version`, the card text with its code; `--card <tg link>` or `--code K-…` finds one, `--page`, `--state open\|all\|<state>`. Needs `write:customs`. |
| `hub custom create` | Record an order from the card's fields (`--file` JSON) and the fan's link (`--page`, `--fan`, `--accepted-by`, `--card`); the same card again answers its order. Prints the code for the card's title. |
| `hub custom step <code>` | One step from the models' group: `--step at_model\|delivery\|partly\|shot\|revision\|revision_done\|refused\|cancel\|message\|edit\|card` with `--message`, `--at`, `--excerpt`, `--part`, `--complete`, `--ordinal`, `--text`, `--reason`, `--kind`, `--card-file`, `--if-version`. Readiness is by the round, per part: a revision is about `--part` or, without it, the whole order; a whole delivery makes its part ready only when it is newer than the last request about that part (by `--at`, the message's own time: give it, or an old message reported now counts as new) and fixes only the requests whose every part is ready. A repeat is `unchanged`; 409 `version_changed` / `edited_by_person` / `not_allowed` exit 4 with `error.reason`. Never a payment or «отдали». |
| `hub custom cards` | COMPOSITE: attach cards to orders and report the cards with no order (`--file` {attach, unmatched, complete}); an unmatched card is the lead's matter until it is attached. |
| `hub shift-report show` | A person's shift report as they see it (`--sender <their Telegram id>`, or `--person <code>`, `--shift <id>`; without `--shift` their latest shift): `enabled` (their switch «сдаёт смену в системе»), the draft's lines «Ваши продажи» and «Рядом» with the rule's words and facts, the versions handed in, `posts` (the post for «Отчётность», one per model), `colleagues`. Needs `write:shift_reports`. |
| `hub shift-report claimable` | The sales of the last 7 days the person may add by hand, nobody's first (`--shift`, `--sender`). Needs `write:shift_reports`. |
| `hub shift-report line` | The person's word on a sale (`--shift`, `--sale <transactionId>`, `--statement not_mine\|share\|mine\|rule`; `--share-with` a colleague, `--note` one line of why for «моё»), only what the person said in their own message. Needs `write:shift_reports`. |
| `hub shift-report comment` | The report's comment, the person's text word for word (`--shift`, `--text`; `--model <slug>` — that model's post alone, as `view.comments` names it; without it every post). Needs `write:shift_reports`. |
| `hub shift-report off-platform` | «Мимо площадки» (`--shift`, `--amount <dollars>`, `--from-whom`, `--what-for`): waits for the owner, never in the sums before the owner confirms it. Needs `write:shift_reports`. |
| `hub shift-report submit` | Hand the shift in as its next version, door `telegram` (`--shift`, `--sender`, `--message <link>`; never without both). Every write carries `--sender`, which must be the person's; 403 `forbidden` = their switch is off, 409 `sender_not_person`. Needs `write:shift_reports`. The doors: `agent-doors.md`, «Shift reports «со слов»». |
| `hub people` | The people registry's feed, who is who: each person's code, kind, role, state (`leftOn`), Telegram (id, handle, the report's tag), Hub logins and agent keys, working pages in order (the first is the main one; a page outside your key's grant is left out, `keyGrantExcludedPages` counts those pages), the schedule (`schedule`: the slot that holds today, else the next; `scheduleSlots`: every line) and rights; pay terms only for a key with `read:pay_terms` (`payTermsIncluded`). `--since <instant>`: only the people changed since (keep the greatest `updatedAt`, ask again from it minus an overlap). It only reads. Needs `read:team`. |
| `hub people propose` | A proposal about a person: it waits for the owner (Workboard, «Люди») and nothing changes until the owner accepts it. Your key never changes a person, and the person's card in the knowledge base is not the way: the registry is the home of who works which pages and when. `--person <code>` and what changes: `--working-page` (the WHOLE list in order, the first is the main one; `--no-working-pages`), `--slot <start>-<end>` by Moscow time with `--slot-from <day>` (`--slot-page` for one page's own line, `--slot-days`; `--slot none` ends the line's slot), `--state invited\|set_up\|working\|left`, `--left-on <day>`, `--telegram-handle`; any other field of the owner's edit from `--file <json>` (displayName, role, telegram.userId, telegram.reportTag, rights, onboarding, note, logins, agentKeys), the flags laid over it. Without `--person`: a new person, whole from `--file` (code, displayName, role…). Always `--reason` (why, in your words; the person's own words as a quote), and `--requested-by`, `--message <link>` when someone asked. An empty change is refused before the call, and so are pay terms, an invitation or any field the edit does not have (`error.details.fields` names them): exit 4, nothing sent. Refusals of the hub come with `error.hint`: 403 — the owner grants `propose:people` to the key; 404 — an unknown person, page, login or key; 409 `code_taken`; 400 — a rule of the registry (a person with a schedule needs `--slot-from`). Needs `propose:people`. The doors: `agent-doors.md`. |
| `hub people proposals` | Your key's own proposals about people and what became of them, the newest first: `state` open (waits for the owner) \| accepted (the change is in the registry) \| rejected \| withdrawn, `decidedAt`, the owner's `decisionNote`, the `change` as proposed. `--since <instant>`: created or decided since. Needs `propose:people`. |

Two operations are deliberately absent: observation PAYLOADS and hydration
DECISIONS are owner only. Your key cannot reach them, and a command for them would
only produce a confident 401. Filing and polling a hydration request are not
absent by design: they exist on the API (above) and simply have no `hub`
command yet.

Every window is `[from, to)` and BOTH bounds are required: `timeline`,
`transcript`, `coverage`, `observations`, `dataset` and `search` all refuse with
a 400 when one is missing, because no operation here substitutes a silent
default, and "asked about January, got last quarter, got nothing" is the original
incident. The single exception is `threads`, which takes no window at all. The
one case where you send neither bound is a `--cursor`, which carries the window
it was minted with; resending any scope flag next to a cursor is a 400.
Timestamps are RFC 3339 with an explicit offset (`2026-01-01T00:00:00Z`).

### Working shapes

Start every investigation by learning what you hold:

```
hub capabilities --pretty
```

Find the fan without knowing which key you have:

```
hub resolve --input "https://fansly.com/<username>" --pretty
```

Ask the capture question before the data question, when the answer will hinge on
a date range:

```
hub coverage --person-platform fansly --person-user 438766025723355136 \
  --from 2026-01-01T00:00:00Z --to 2026-02-01T00:00:00Z --pretty
```

Read a thread, deleted messages included (that is the default, because a deleted
message is a fact of the investigation). Both window bounds are required:

```
hub transcript --page-label lora-2 --conversation 810272281019305984 \
  --from 2026-01-01T00:00:00Z --to 2026-02-01T00:00:00Z \
  --limit 200 --claim-field textPlain
```

Read a chat around one sale, small enough to read whole. `--around` takes the
instant (RFC 3339 with an offset) and asks for `--before-hours` before it
(default 6, 1 to 72) and `--after-hours` after it (default 1, 0 to 72); it never
goes with `--from`/`--to` or `--cursor` (exit 4, nothing sent). `--compact`
prints each message as `ref`, `at`, `atMsk` (Moscow time), `role`, `direction`,
`text` (one line, at most 160 characters, a cut one ends with «…»), `priceUsd`,
`tipUsd`, `mediaCount`, `deleted`, `isOpened`, beside `window`, `returned`,
`truncated` (another page waits: follow `delivery.nextCursor` with `--cursor`
alone), `hint`, `delivery` (`nextCursor`, `matchedInScope`) and the answer's
whole `conclusion`: `blockers`, and exit 3 under `--fail-on-partial`, are the
full transcript's. The whole text of a message is in the transcript without
`--compact`:

```
hub transcript --page-label mia-1 --conversation 8800000001 \
  --around 2026-11-15T15:00:00+03:00 --compact --fail-on-partial
```

What a sale bought, in `hub sale-context`: `purchaseTarget` (null for a tip, a
subscription, a stream tip) is Hub's one answer, computed once:

- `dm_offer`: the chat's PPV that carried the bought media (Fansly) or the
  message unlocked with the purchase (OnlyFans): `messageRef`, `sentAt`,
  `sender` (a login, null without an author), `text` (with `read:messages`),
  and `alsoOnWall`: the same media was on the wall by then too (`wallPostRef`,
  null when Hub does not know the post). A PPV stays the chat's either way.
- `wall_post`: bought on the wall: a post carrying the media or set by the time
  of the purchase (`source: "creator_posts"`), the offer's wall placement
  (`"media_offer_locations"`; `postRef` null when the post is unknown), or a
  post purchase itself (`"post_purchase"`). A post made later takes nothing back.
- `unknown`: Hub cannot tell. `no_correlation`: the platform named no content;
  `offer_not_captured`: it did, and Hub holds neither the chat message nor the
  wall post. Never read a PPV of the same price into it.

`archive.pricedMessage` is deprecated: it is now the `dm_offer` with its time
known (never a message guessed by its price), null otherwise, and a later Hub
stops sending it. Read `purchaseTarget`.

Continue a traversal. Send the cursor and NOTHING else: the cursor carries the
window and the filters, and resending them is an error. The value is the opaque
string from `delivery.nextCursor` of the previous response, copied verbatim:

```
hub threads --cursor c2NvcGU6bG9yYS0yOjgxMDI3MjI4MTAxOTMwNTk4NA
```

Query a dataset. Field names are the dataset's OWN wire names (`hub
capabilities` prints them per dataset; the transactions dataset has
`transactionType` and `grossMills`, not `type` and `amountMills`, and a field
outside the allowlist is a 400 before any SQL runs). Filters are
`field:op[:value]`; a JSON value is parsed as JSON, so `in` takes an array:

```
hub dataset --page-label lora-2 --dataset transactions \
  --from 2026-01-01T00:00:00Z --to 2026-02-01T00:00:00Z \
  --filter 'transactionType:in:["tip","message_purchase"]' \
  --filter grossMills:gte:1000 \
  --sort occurredAt:desc --limit 100
```

For OnlyFans subscription activity, choose the grain explicitly. `subscriptions`
is the mutable one-row-per-fan relationship snapshot; its window and default sort
use `startedAt`, so it cannot represent a renewal or a later return as another row.
`subscription_events` reads the already-stored `subscription.started` and
`subscription.renewed` facts from `domain_events`, windows them by `occurredAt`,
and returns `phase`, the provider's nullable `subType`, and a nullable `fanId`:

```
hub dataset --page-label lora-vip-of --dataset subscription_events \
  --from 2026-08-11T00:00:00Z --to 2026-08-19T00:00:00Z \
  --sort occurredAt:desc --limit 200
```

These are events Hub actually stored, not a completeness proof and not the
OnlyFans aggregate metric. `phase` preserves the webhook event type, so a
returning subscriber remains `phase=renewed`. When the business question is the
OnlyFans new/return cohort, count `phase=started` plus
`phase=renewed, subType=returning_subscriber`; do not discard the latter or
rewrite the stored phase. `fanId` is returned only when the stored event identity
still resolves to a fan of that page. Legacy v3 events that accidentally stored
the creator id, and identities removed by erasure, keep their event row but expose
`fanId=null`; the read path never rehydrates identity from raw capture payloads.
OnlyFans also sends the top-fan award under the subscription notification
(`subType=customer_award_for_model_top`). It is no subscription and is never a
row here, under either phase or any filter; the stored event still counts toward
the plane floor.
Read the `domain_events` plane floor and blockers before reporting an absence or
a total.

`followers_daily` is the page's follower rollup, one row per day:
`newFollowers` counts the follow relationships Hub stores whose `followed_at`
falls on that day (a later unfollow still counts), and `followersCount` is the
total Hub knew for the day (null = not known). `businessDate` is a Moscow day,
as in every daily rollup of Hub (`fan_spend_daily` too). The rollup is rebuilt from the stored follows, so a past day
can still move: re-read the recent days rather than trusting a value you read
once. A day with no row has no stored follow, which is not a capture proof:

```
hub dataset --page-label lora-1 --dataset followers_daily \
  --from 2026-10-02T00:00:00Z --to 2026-10-10T00:00:00Z --sort businessDate:asc
```

`transactions.relatedMessageRef` is a legacy, misnamed compatibility alias for
the provider's generic correlation key. It is NOT proof of a related message;
use `correlationRef` in new work.

To read tip money and exact captured conversation/note context in one row, use
`tip_transactions`. It starts from every active ledger tip on both platforms,
then left-joins context by the exact provider tip id. It requires all three
capabilities: `read:datasets`, `read:money`, and `read:messages`; successful
reads are audited because `tipMessageText` is provider-verbatim fan copy:

```
hub dataset --page-label lora-1 --dataset tip_transactions \
  --from 2026-07-01T00:00:00Z --to 2026-08-01T00:00:00Z \
  --filter correlationRef:eq:TIP_ID \
  --claim-field grossMills --claim-field contextState \
  --claim-field capturedConversationRef --claim-field tipMessageText --pretty
```

`contextState=captured` means the exact sidecar exists. On a captured row, a
null note is `source_did_not_provide`, while a supplied empty string is
`observed_empty`. `contextState=not_captured` keeps the tip row visible and marks
`capturedConversationRef` and `tipMessageText` as `not_captured`; OnlyFans uses
this state because its context lane is not implemented. An eligible Fansly tip
without context also emits `internal_capture_gap` even if filters remove that
row, or no claim fields were declared, so an empty note-filter result cannot prove
that no notes exist. Follow its `recapture` remedy. Retained-raw backfill may
close some historical gaps, but cannot recover a DM page that was never retained.
There is deliberately no message ref: conversation membership is not message
identity.

Creator posts use the same operation and command; there is no second posts API.
The row carries `postRef`, verbatim `postText`, `publishedAt`, observation bounds
and `attachmentCount`. Because the text is verbatim, the key needs BOTH
`read:datasets` and `read:messages`, and every successful read is audited. List a
page's posts newest first:

```
hub dataset --page-label lora-2 --dataset posts \
  --from 2026-07-01T00:00:00Z --to 2026-08-01T00:00:00Z \
  --sort publishedAt:desc --limit 100 \
  --claim-field postRef --claim-field postText
```

Read one known post through an exact registry filter:

```
hub dataset --page-label lora-2 --dataset posts \
  --from 2026-07-01T00:00:00Z --to 2026-08-01T00:00:00Z \
  --filter postRef:eq:post-42 --claim-field postText
```

Post monetization has two deliberately separate temporal axes. The current
one-row-per-post snapshot keeps `publishedAt` as its window column. To answer
"what does Hub currently hold under post X", use a broad publication window
and the exact post ref; `publishedAt` and `lastObservedAt` are both filterable,
but the latter is observation time, not money time:

```
hub dataset --page-label lora-1 --dataset post_monetization \
  --from 2025-01-01T00:00:00Z --to 2027-01-01T00:00:00Z \
  --filter postRef:eq:POST_REF \
  --claim-field postTipTotalMills --claim-field tipGoalRef \
  --claim-field lastObservedAt --pretty
```

Ordinary Fansly posts capture runs every six hours and revisits posts published
inside a frozen 14-day horizon, continuing past the previous head and capturing
one wholly older boundary page. This catches late tips during a normal campaign,
but it is not permanent refresh for every historical post. For a post older
than that horizon, use `lastObservedAt` to qualify the snapshot as point-in-time;
do not call its current counter or goal live without newer evidence.

Individual captured tips use their own `postTipOccurredAt` window. A non-null
`postTipGoalRef` is exact type-7100 target evidence. A null ref is unattributed:
Fansly's live flat `/tips` item proves the post but supplies no per-tip goal
discriminator, so its row `fieldStates.postTipGoalRef` is
`source_did_not_provide`, never `observed_empty`. `postTipMessageText` is
provider-verbatim fan copy, so this whole dataset needs `read:datasets` +
`read:money` + `read:messages` and every successful read is audited:

```
hub dataset --page-label lora-1 --dataset post_tips \
  --from 2026-07-27T00:00:00Z --to 2026-08-02T00:00:00Z \
  --filter postTipPostRef:eq:POST_REF \
  --sort postTipOccurredAt:asc --limit 200 \
  --claim-field postTipAmountMills --claim-field postTipGoalRef \
  --claim-field postTipMessageText --pretty
```

`tip_goals` is the aggregation surface: it returns one deterministic latest
row per shared `tipGoalRef` plus `linkedPostCount`. Do not sum repeated
`tipGoalCurrentMills` values from `post_monetization`.

The sum of `post_tips` rows is NOT required to equal `postTipTotalMills`.
Fansly's snapshot total includes `attachmentTipAmountMills` (tips targeting
replies/attachments), while `/tips?targetIds=<post>` may not return a row whose
actual target was that reply. Report the captured rows and any difference;
never fill it by inference. On every post-tip read, treat `parse_debt` or
`rejected_rows` in `capture.gaps` as a blocker and follow the local-replay
remedy. Person/timeline expose attribution separately from `money` so the same
payment is never added twice; verbatim tip messages remain dataset-only.

V1 has no post full-text search. Do not imitate one with `contains` or ILIKE;
those operators are deliberately absent. `hub capabilities` reports the global
posts capture state as `unknown` because collectors roll out per page. The
page-scoped response's `creator_posts.captureFloor`, gaps and blockers are the
evidence to use for that page. A `before_capture_floor` gap has remedy
`none: journal_before_capture_start`: after the one-time retained-history walk,
ordinary collection only revisits the rolling horizon, so simply running it
again cannot prove history from before the recorded floor.

For a page total, do NOT paginate and add row responses. Ask the same operation
for one summary. It returns no `items`; `summary.groups[]` keeps currencies
separate and gives `transactionCount`, `grossMills`, `netMills` and nullable
`feeMills` over every matching transaction row in the one Hub snapshot:

```
hub dataset --page-label lora-1 --dataset transactions \
  --from 2026-07-01T00:00:00Z --to 2026-08-01T00:00:00Z \
  --summary
```

The wording boundary is literal: `summary.basis` is
`matching_rows_in_hub`. Report «Hub хранит X за июль», never «на платформе было
ровно X». This mode computes a windowless page transaction floor and needs no
cursor; thread hydration has no bearing on it.

### The Fansly statistics, catalogue and money datasets (endpoints-cover)

Thirteen datasets landed with WP-S1, over what the F1–F7 and F4 capture lanes
write. **All thirteen are Fansly-only.** On an OnlyFans page they answer empty
forever, and `hub capabilities` says so per dataset — check `platforms` before
you conclude anything from a zero.

| dataset | what it answers | capabilities |
|---|---|---|
| `traffic_daily` | profile and account-media traffic per bucket, by raw source code | `read:datasets` |
| `media_stats` | one media's buckets with its catalogue head and sale figures | `+ read:money` |
| `top_media` | what Fansly ranked over a window | `read:datasets`, or `read:content` |
| `top_tags` | this page's top FYP tags per window | `read:datasets` |
| `revenue_mix` | the platform's own daily earnings breakdown by type code | `+ read:money` |
| `message_media_sales` | what was offered and bought in DMs | `+ read:money + read:messages` |
| `comments` | reply bodies over the attempted back catalogue | `+ read:money + read:messages` |
| `likes` | liker identity — **empty on Fansly**, see below | `read:datasets` |
| `vault_media` | album ↔ raw-media membership (`mediaRef`); optional `mediaOfferRef`, both vaults | `+ read:messages`, or `read:content` |
| `notifications` | every notification row, every code, verbatim | `read:datasets` |
| `subscription_tiers` | one row per PLAN: the price truth, not the tier base | `+ read:money` |
| `payouts` | payout requests with masked methods | `+ read:money` |
| `capture_coverage` | how far back each plane reaches, as data | `read:datasets`, or `read:content` |

**OnlyFans payouts live elsewhere.** `payouts` above is Fansly's. For an
OnlyFans page read `ofapi_payout_requests` (`+ read:money`, claim field
`ofapiPayoutRequest`): one row per invoice as OnlyFans lists it, latest
observation wins (`state` moves from `new` to its final value), with
`amountMills`, `currency`, `state`, `rejectReason` and `requestedAt`. The
scheduled read takes only the newest 50 requests per run; its `captureFloor` is
the oldest request Hub holds, and anything earlier is "Hub holds no record",
never "OnlyFans paid nothing".

Two names moved. `purchase_history` is **gone from the catalog entirely** — it
was never a dataset, only a sync-stream name with no serving table, and
`message_media_sales` is what answers the question it stood for. `fan_earnings`
is still planned and still has no serving projection.

**The scope-pairing rule.** `message_media_sales` requires `read:messages` AND
`read:money` together, and refusing one refuses the query. A row saying "this
fan bought offer 3 of message X" discloses a conversation as much as a payment:
a buyer identity, or a per-message sale count, IS a purchase disclosure, and
there is no threshold below which it stops being one. `comments` rides the same
capability for the ordinary reason — it hands over prose someone wrote.

**Coverage first, and never read no-rows as zero.** Every one of these datasets
declares the capture planes it reads, so `capture.planes[]` comes back populated
and `captureFloor` is real. Before you report a number from any of them, read
the floor; before you report an ABSENCE, read `capture_coverage` for the same
page. These lanes are flag-gated and page-allowlisted, and the allowlists FAIL
CLOSED (empty = no pages). A page that was never enabled holds nothing, and
nothing is not zero:

```
hub dataset --page-label lora-1 --dataset capture_coverage \
  --from 2026-01-01T00:00:00Z --to 2027-01-01T00:00:00Z \
  --sort updatedAt:desc --limit 100
```

Read `status` in the `(status, acquisition_mode, proof)` vocabulary. Only
`provider_exhausted` means "that is all there is". `window_captured` means one
window was captured and the surface beyond it is unproven. `not_started` and a
missing row are different again — the first is a lane that has never run, the
second is nobody having claimed anything at all.

**The `posts` plane (Fansly, one row per page, scope `''`)** answers "was a
post published then?". `provider_exhausted` / `empty_window`: a full walk
reached the timeline's empty page (`proofObservationId`) and every 6-hourly
refresh since connected to it — every post published up to `newestCapturedAt`
(when the latest walk asked for the timeline's head) is captured;
`oldestCapturedAt` is the oldest post. The claim is current while `nextProbeAt`
(head + 18 h) is ahead. `window_captured` with `floor_unproven` or `head_gap`:
only the refresh's 14 days are held, a backfill was asked for;
`auth_blocked`, `contract_drift` and `window_captured` / `head_stale`: the
walk failed and the head stopped. Only a current `provider_exhausted` row lets
you say "no post was published at that time".

**`likes` is empty on Fansly, on purpose.** No Fansly like code is
live-confirmed, so the liker lane writes nothing and the catalog reports
`captureState: not_captured`. The dataset exists so the hole has a name: an
omitted dataset and an empty one are indistinguishable to a reader, and only one
of them is honest. Never report "nobody liked this post".

**Raw code + label + mapping version.** Every labelled enum on these datasets is
served three ways, and the RAW CODE is the fact. `sourceCode='44011'` with
`sourceLabel='suggestions_visits'` and `mappingVersion=2`; `typeCode=2010` with
`typeLabel='media'`; `typeCode` on notifications with `typeLabel` and a
`typeConfidence` of `confirmed` or `inferred`. Filter and group on the CODE.
The label is this build's reading of it and has been wrong before — the shipped
notification map was wrong on eight of sixteen codes, including both purchase
events — and a label can change under you when the mapping version bumps.

Two label traps worth naming:

- **One revenue label, two live codes.** `media` is both `2010` (legacy) and
  `2110` (current); the same is true of media sets, tips, locked text, stream
  tickets, subscriptions and referrals, and this ledger reaches back to
  2025-03-06. `typeEra` tells you which half you are holding. Grouping by
  `typeLabel` merges the pair — which is what Fansly's own chart does; grouping
  by `typeCode` keeps them apart. Pick deliberately.
- **A traffic family has two members and they are not the same metric.** Member
  1 (`measure: "visits"`) is the count the creator's widget shows and always
  carries zero interaction time; member 0 (`measure: "dwell"`) carries the dwell
  time with its OWN, differing view count. **Never sum them.** A code whose
  `measure` is null is one this label version cannot name — it is served anyway
  (A1) and must not be folded into a neighbouring family.

**NET is served; GROSS is derived.** Fansly's `saleStats.total` is the
creator's NET share after the platform's 20 % cut, and that is what
`salesNetMills` holds, verbatim. `salesGrossMillsDerived` is computed at read
time (`net / 0.8`) and its name says so. **Never add a net figure to a gross
one** — not across `revenue_mix` (which stores both separately and never derives
one from the other), not between `media_stats` and `transactions`, not anywhere.
When you report a sale, say which basis you are reporting.

**Per-media watch metrics do not exist.** The per-media statistics route serves
seven stat keys and no video fields at all, for a video asset. `media_stats`
therefore has no watch columns rather than always-null ones. The account-level
media datapoints DO carry them, and any average built from those components is
OURS: the platform serves no averages anywhere in this payload, so a figure of
that shape was computed by this system and must be reported as such.

**The dashboard's numbers will not match Fansly's own 30-day widget, and that is
correct.** Fansly leaves the Suggestions visit code (`44011`) out of the
denominator of its 30-day percentages; we count every raw source. The shares
differ; neither is wrong; the raw codes are on every row so either can be
reproduced. This applies to the 30-day view only — the last-24h comparison needs
no adjustment. If someone asks why a number disagrees with the platform page,
this is usually the answer, and the answer is an explanation, not a correction.

### OnlyFans links: the series and who brings the traffic

Three OnlyFans-only datasets serve the tracking and trial links Hub reads from
OFAPI's stored lists four times a day (03:45, 09:45, 15:45, 21:45 UTC), and the
dated "link → channel → contractor" bindings the owner keeps in Hub.

| dataset | what it answers | capabilities | claim field |
|---|---|---|---|
| `campaign_snapshots` | one row per link per usable read: clicks, claims, subscribers, spenders, the vendor's net revenue | `+ read:money` | `linkStatSnapshot` |
| `campaign_runs` | every attempt to read a page's list, failed and skipped ones included | `read:datasets` | `linkStatRun` |
| `campaign_bindings` | which channel and contractor a link belonged to, and from when | `read:datasets` | `trafficLinkBinding`, `trafficChannelContractor` |

**Cumulative, as observed.** Every counter and `vendorRevenueNetMills` is the
vendor's running total at `observedAt`, not a day's increment; a daily delta is
your subtraction of the last reads before two day boundaries. `businessDate` is
the Europe/Moscow day of `observedAt`. `claims` exists on trial links only (null
on tracking links); `subscribers` is what the vendor counts. Money is the
creator's NET after the OnlyFans fee, refunds and chargebacks — never take the
fee off again; `vendorChargebacksMills` is already excluded from it. A null
`spenders` or `vendorRevenueNetMills` means the vendor had not computed it, never
zero. A falling money figure is the vendor recalculating, not a loss — after an
OFAPI account change it did so once already (September 2026, −$748.80);
`bindingChanged: true` marks the first read under a new account, and
`bindingChanged: null` a read written before that flag existed (2026-10-09).

**Only usable results are points of the series.** `campaign_snapshots` serves
the reads of runs that count as a result of their window; everything else is an
attempt and lives in `campaign_runs`, with `status` (`complete`, `partial`,
`truncated`, `failed`, `skipped`), `reason` and `usableResult` — the same rule
the snapshots are filtered by. A window with no usable row in `campaign_runs`
is a hole; its rows say why (a window that passed with no attempt at all is a
`skipped` / `window_missed` row). Both series datasets window and sort on
`observedAt`, oldest first, and their `captureFloor` is the page's first read:
2026-07-22 12:17 UTC on production. Nothing before it was ever read.

Read the series forward from a watermark, one page at a time, and continue
with the cursor until `delivery.nextCursor` is null:

```
hub dataset --page-label lora-vip-of --dataset campaign_snapshots \
  --from 2026-10-01T00:00:00Z --to 2026-10-09T00:00:00Z \
  --filter linkKind:eq:trial --limit 200 --claim-field linkStatSnapshot
```

```
hub dataset --page-label lora-vip-of --dataset campaign_runs \
  --from 2026-10-01T00:00:00Z --to 2026-10-09T00:00:00Z \
  --filter usableResult:eq:false --limit 200 --claim-field linkStatRun
```

**Bindings are stretches.** A link has at most one channel and a channel at
most one contractor at any instant, each dated on its own. `campaign_bindings`
returns one row per stretch over which both are constant: `[validFrom,
validTo)` (null `validTo` = still in force), a contractor change inside a
binding splits it, and a stretch no contractor covers has a null
`contractorKey`. The binding's own interval and the contractor term's ride
along (`bindingValidFrom` / `bindingValidTo`, `contractorValidFrom` /
`contractorValidTo`). `validFromBasis` says how the binding's start is known:
`confirmed`, or `assumed_link_created` — nobody knew, and the link's creation
date stands in; `contractorValidFromBasis` says the same of the contractor's
term. Never present an assumed start as an established one. The window applies
to a stretch's start, so ask for the whole list with a wide one; there is no
capture floor here, because bindings are configuration, not captured history:

```
hub dataset --page-label lora-vip-of --dataset campaign_bindings \
  --from 2000-01-01T00:00:00Z --to 2100-01-01T00:00:00Z --limit 200
```

A link with no row has no channel in Hub — report it as "without a channel",
not as organic traffic.

### OnlyFans links: Hub's own money per link

Beside OFAPI's figure, Hub computes its own: the posted transactions of the
fans a link brought, split equally when a fan's periods on several links
overlap (rule `ofapi_subscription_period_equal_split.v1`, named on every row).
A fan's period on a link is open while the link's subscriber list holds him
flagged active; Hub reads those lists four times a day.

| dataset | what it answers | capabilities | claim field |
|---|---|---|---|
| `campaigns` | one row per link: its latest snapshot, the channel and contractor bound now, OFAPI's and Hub's money | `+ read:money` | `hubLinkMoney`, `linkStatSnapshot` |
| `campaign_money_daily` | Hub's money per link and Europe/Moscow business day | `+ read:money` | `hubLinkMoney` |

**Each link has its own floor.** `hubMoneyFloorAt` (`campaigns`) and `floorAt`
(`campaign_money_daily`) are where Hub's figure for the link begins — the start
of its first fully read fan list (the earliest is 2026-10-09 03:30 UTC). Hub
says nothing about the time before it: never compare OFAPI's all-time revenue
with Hub's figure as if both started at the link's creation. A link with no
floor has `hubRevenueNetMills: null` — unknown, not zero. There is no
page-wide capture floor on these datasets.

**Posted money only.** `hubRevenueNetMills` counts posted transactions, net
after the OnlyFans fee — the same basis as `vendorRevenueNetMills`;
`hubPendingMills` is money still pending and is never part of it. A chargeback
or refund takes the shares of the purchase it reverses and stands on its own
day. The split is decided over all the page's links before any filter, so a
filtered sum never inflates a shared transaction.

**Moving figures.** Hub's figure changes after the fact when a fan's period is
confirmed closed (two lists without him) or money settles — `convergence:
"converging"`. `campaign_money_daily` has a row for a day with any share of the
link; a day after the floor without a row had none. Its window and sort are
`dayStartAt` (00:00 Moscow as a UTC instant):

```
hub dataset --page-label lora-vip-of --dataset campaign_money_daily \
  --from 2026-10-01T00:00:00Z --to 2026-10-31T00:00:00Z \
  --filter linkRef:eq:11170786 --limit 200 --claim-field hubLinkMoney
```

`campaigns` is windowed by `lastObservedAt` (the link's latest read), so ask
for the recent past to get every live link. When the two figures differ, the
usual reasons are the vendor's own recalculations, money still pending in Hub,
chargebacks Hub's ledger has not reconciled yet, and the two figures covering
different stretches (the vendor computes rarely); the owner's «Ссылки
OnlyFans» screen states which one applies per link.

### Files and post attachments

`raw_media` identifies a platform file by `(page, mediaRef)` independently of
offers. `filename` is the provider filename; `vault_media.customFilename` is
the album membership label. Duration is milliseconds and `frameRateMilli` is
FPS × 1000. Original dimensions and delivery dimensions have separate fields.
Missing metadata is null. These datasets require `read:datasets` + `read:messages`
because names and album titles can contain user-written text — or `read:content`
alone (below); signed delivery URLs are absent.

```sh
hub dataset --page-label lora-1 --dataset raw_media --from 2024-01-01T00:00:00Z --to 2026-10-01T00:00:00Z --claim-field rawMedia --pretty
hub dataset --page-label lora-1 --dataset post_attachments --from 2024-01-01T00:00:00Z --to 2026-10-01T00:00:00Z --filter postRef:eq:951216338532048896 --claim-field postAttachment --pretty
hub dataset --page-label lora-1 --dataset vault_media --from 2024-01-01T00:00:00Z --to 2026-10-01T00:00:00Z --claim-field vaultInventory --pretty
```

`post_attachments` expands every slot into its bundle members and explicit
`main`, `offer_preview`, `bundle_preview` roles. Use the returned row `key`;
`(postRef, pos)` alone is not unique. `attachmentIndex` is zero-based; bundle
`memberIndex` is one-based, and direct offers use zero. A preview ref becomes
a media ref only when the corresponding raw file has been observed. Unresolved
relations remain rows with `linkState`; they also produce an internal capture
gap. A resolved platform link is not proof that a particular local file matches.

`vault_media.lastFullWalkAt`, `fullWalkRef`, and `fullWalkObservedCount` describe
the last validated full unfiltered creator-album walk. They are null until one
has finished. `missingSince` means the member was absent from such a walk,
not that the provider deleted the file. Partial, capped, malformed, or interrupted
walks cannot mark membership missing. Unchanged albums are revisited after seven
days within the existing request budgets; this is not a seven-day freshness SLA.

`lastObservedAt` dates source evidence, **not a change-feed position**. Use the
sortable/filterable `rowUpdatedAt` on `posts`, `raw_media`, `post_attachments` and
`vault_media` for routine incremental reads, with an overlap on the saved time.
For joined datasets it is the greatest participating projection write time,
including the file/offer/bundle or album/scan metadata. Keep `from/to` on the full
source history you track; narrowing publication/first-observation dates to the
poll interval would hide old rows repaired today. Use `rowUpdatedAt >= saved time
minus overlap`, sort ascending, follow all cursors and upsert stable keys.

Collect touched post refs from **both** posts and post_attachments. For each,
read and replace the complete current attachment set; an empty set removes old
local attachments. Polling only existing attachment rows misses a post whose last
slot was removed. A timestamp is not a tombstone or a commit sequence: concurrent
long transactions, rebuilds and interrupted pagination need reconciliation.
Traverse complete history initially, after rebuild/recovery and periodically to
repair discrepancies. Neither time overlap nor pagination proves a frozen snapshot
or every intermediate state. Do not infer “never posted” from an empty result.

OnlyFans posts point directly to raw media ids, with its string type preserved
as `providerType`; Fansly numeric `mediaType` is not invented for OF. OF Vault
and stories remain outside this supported surface. `posts.fypFlags` is the raw
Fansly value, not a verified publication label or proof of an FYP impression.

### The page's own material alone (`read:content`)

`read:content` reads the page's own published material and its statistics with
that capability alone: `posts`, `post_attachments`, `raw_media`, `vault_media`,
`creator_stats_media_daily`, `creator_stats_media_likes`, `top_media`,
`capture_coverage` and `sync_streams` — `ownContent: true` in `hub capabilities`.
It needs no `read:datasets` and opens nothing else: no thread inventory, fans,
notes, comments, purchases, money or message text (each of those is a 403
`agent_capability_missing`). It is the right for a client that tracks content
rather than conversations (ContentOps). `requiredCapabilities` in the catalog
stays the requirement for keys without it; a key holding both reads these
datasets either way.

### Usage

Your key has no daily budget, no rate limit and no concurrency ceiling.
`hub capabilities` reports today's consumption (requests and rows). Paid
hydration still waits for the owner's approval.

## Habits that keep you honest

1. Run `hub capabilities` first. Knowing your grant prevents most false negatives.
2. Declare `--claim-field` for whatever your conclusion will rest on.
3. Read `conclusion.blockers` before you read `data`, and never read the exit
   code instead: `0` means the call worked, not that the answer is whole.
4. Quote `capture.planes[].captureFloor` for the plane your answer rests on (or
   the item's own `captureFloor`) whenever you report an absence over a date
   range. There is no top level `capture.captureFloor` to quote.
5. Use `--fail-on-partial` in anything automated.
6. When a plane says `not_read`, say so in your answer rather than reasoning past
   it.
7. Never write "nothing happened before DATE". Write "this system holds nothing
   before DATE". They are different claims and only one of them is checkable.
