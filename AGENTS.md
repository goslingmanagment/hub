# Agency Hub

The agency's backend: Fansly and OnlyFans sync into Postgres, the API for clients (extensions, desktop),
chatters' AI features, the owner's dashboard. Production is `agency-de` (`root@152.53.191.242`, `/opt/agency-hub`);
`45.8.230.111` is the old server, switched off: start or deploy nothing there.

## Running it and seeing a change
- `pnpm install && pnpm dev` — `.env`, Postgres in Docker, migrations, API + worker + dashboard in one terminal.
- `pnpm dev:seed-client` — dev data: `dev-owner` / `dev-owner-password` (dashboard), `dev-chatter` /
  `dev-chatter-password` (client token), pages `dev-lora-of`, `dev-lora-vip-of`.
- Dashboard: http://localhost:5173 (Vite, proxied to the API) — look at UI changes there, with your own eyes.
- `pnpm dev:demo` — the dashboard alone, every screen full of an invented agency (no Docker, no API):
  http://localhost:5180, `/__demo/role?as=team_lead|chatter` switches the role (a team lead and a chatter land in Workboard). Data: `packages/demo/fixtures/`
  (typed by the contracts, checked by `pnpm typecheck`). A new screen or API field gets its fixture there.
- Two products, two frames (`packages/ui` Place.tsx; menus from `packages/ui/src/screens.ts` by each row's `product`):
  Hub = the console (`apps/dashboard`, the owner's alone, `hub.`), Workboard = `apps/workboard` (every role, ONE address:
  `workboard.…/workboard/` since 2026-11-17; Hub's server sends `hub.…/workboard/*`, and `chatgoose.…/workboard/*` while
  nginx there sets `X-Workboard-Moved`, there through the sign-in hand-off). `chatgoose.` stays one of Hub's names: the
  released extension frames the board from `chatgoose.…/workboard/frame/*`, and its `/login` serves the static reports.
  The product's name opens the switcher (`auth/me` `products`). Old addresses: one table, `packages/ui/src/old-addresses.ts`.
  ContentOps (the content managers' product) is its own repository, `~/code/4-content/contentops`, with its own
  entrance: a content manager signs in on ContentOps' form, its server asks Hub (`services/contentops-signin.ts`,
  `sso/password|link|password-change|logout`, key `signin:contentops`; an owner's login is refused there), and her
  invitation and reset links lead to `contentops.…/join#…`. In Hub such a login opens ContentOps alone
  (`services/content-manager-operations.ts`).
  `pnpm dev:workboard:demo` → http://localhost:5190/workboard/ on the same demo data (`/workboard/__specimen` — every
  component). Against a local API: `pnpm dev:workboard` (proxies `/api` to :3000). The console's dev servers proxy
  `/workboard` to Workboard's (5190 for `dev:demo`, 5191 for `dev:dashboard`), run it beside. To see both names and the
  switcher, open the console's demo as `http://hub.localhost:5180` and `http://chatgoose.localhost:5180` (the demo
  answers the hand-off itself).
- API: `curl localhost:3000/api/v1/health`; the token and sample requests — `docs/runbooks/client-dev-hub.md`.
- AI without spending money: `pnpm dev:fake-ai` + the variables from the same runbook.

## Checks and PRs
- Locally only what you touched: `pnpm typecheck`, `pnpm exec eslint <files>`, `pnpm exec vitest run <files>`.
  Integration tests (`*.integration.test.ts`, need Docker) and the full run are CI's job. Every vitest run starts a
  test Postgres when Docker is up; `HUB_TEST_POSTGRES=off pnpm exec vitest run <unit files>` skips it.
- Open the PR ready + `gh pr merge --auto --squash`; wait for CI with one background command
  (`gh pr checks <n> --watch`). Integration runs on a PR by itself when DB/sync/network is touched; main runs everything.
- Rebase on main with `scripts/rebase-main.sh`: the generated contract files are regenerated, never merged. A new export
  in `packages/db/src/index.ts` or `packages/contracts/src/index.ts` goes in its place by path (CI checks the order).
- CI runs only on GitHub-hosted runners (the repo is public: free, and never on the owner's PC); a full run
  is ~2.5 min. Never use `[skip ci]`: every main commit must have a Quality Gate, without it the deploy refuses.
- Tests check behavior. Do not pin the text of CI, compose, deploy scripts, docs or migration SQL with tests.

## Deploy
- `scripts/deploy.sh` deploys `origin/main` (or `scripts/deploy.sh <sha>`): it fetches, makes a throwaway
  worktree, checks main's green Quality Gate, runs a dist-only deploy, writes a log file and cleans up.
  Prints ≤ 15 lines: version, new migrations, health, log path. Run it in the background.
- `scripts/deploy.sh --dry-run` — everything except the deploy. After a `package.json`/lockfile change:
  `scripts/deploy.sh -- --mode full`. A red main blocks deploys; whoever deploys fixes main.
- You deploy your own merged work yourself. `--skip-ci-gate` — only on the owner's word.

## Dangerous — only when the owner asks
- Writes to the production DB, manual changes on production, deleting data. Reading production is free
  (SSH, the `hub` skill, SQL only in a read-only transaction).
- Money and messages to real people (sends to Fansly/OnlyFans, Telegram).
- Only the owner changes the Fansly request pace (≥ 2 s between requests of one page). An upload's parts (PUTs to S3,
  not Fansly) go outside it, up to 3 at once per page, through the page's browser and proxy (owner, 2026-11-03).
- Never deploy or roll back Hub to a commit older than `435db0063cae` (Deploy #1, `hot_zstd` readers; `scripts/deploy.sh`
  refuses one): since 2026-12-09 Sync Engine observations run in `pointer_only` (`captureEngineCasMode = pointer_only`,
  inline `observations.payload` NULL); operational rollback is setting `captureEngineCasMode = off` (new rows journal
  inline again; written `hot_zstd` rows stay readable).

## Code rules
- AI keys, prompts and money accounting live in Hub, not in clients. Platform money is BIGINT mills ($0.001),
  AI spend is micro-USD; only the constructors from `packages/shared/src/money.ts`.
- Captured platform data is journaled in `observations` first; scheduled deletion of facts is forbidden.
- An outgoing platform command gets at most one attempt; never auto-retry an indeterminate send. The one exception:
  an upload part's PUT to S3 — the same presigned URL and bytes — goes up to 3 times (owner, 2026-11-03).
- Platform requests go only through the egress resolver (`apps/runtime/src/services/egress`).
- Migrations are forward-only, numbered with the next free number. If the old image runs on the new schema
  unchanged (a new table, a nullable column, an index), the migration's header carries the line
  `-- agency-hub:rollback-compatible — <why>`: then a failed deploy rolls itself back. List it nowhere else.
- `schema.ts` holds only the tables the query builder uses; a table used through raw SQL is defined by its migration alone.
- After an API contract change — `pnpm contracts:generate` (CI compares). A client that needs the new API
  re-vendors the SDK: `node scripts/vendor-sdk.mjs ../<client>/<path to kernel-sdk>`.
- The money, deletion, erasure and test-DB isolation guards say in their error message which file and line
  to add to — do as it says.

## One home for each thing
Hub is the home of the agency's WORK objects; the ledger keeps accounting, ContentOps keeps files. Before adding a
table, a screen or a computation, find the thing's home here — a second home for the same thing is a bug.
The one map of the whole system — every part, entity, door between parts, sign-in and copy — is `~/code/SYSTEM.md` on
the owner's machine (outside this repository); a change that moves a home or adds a door updates it in the same task.
- **People**: the registry (`apps/runtime/src/services/people`, tables `people`, `person_*`). A login is not a person
  (`person_logins`); never rename `users.username`: scripts outside the repo match by it. Pay terms are money:
  owner-only, never serialised into anyone else's session. Where a person is paid (`person_payout_details`, written by
  the person on Workboard «Начало», `services/people/start.ts`) is the person's own session's and the owner's card's only;
  a narrow session (from the extension, no password) is told only whether it is written, never the text.
  A newcomer's way to the first shift is read live from the facts (`start.ts`), never ticked by hand.
- **Whose a sale is**: only `apps/runtime/src/services/sale-rule.ts`, written to `sale_homes` (`sale-homes.ts`) and
  served to the ledger on `GET /api/v1/agent/sale-homes/feed` (`sale-homes-feed.ts`, 0441); schedule slots and
  «left the team» come from the people registry. Never compute it anywhere else. Input writers enqueue affected Moscow
  days into `sale_home_refresh_due` in their own transaction; one per-day advisory-locked refresh handler
  (`refreshSaleHomesForDay`) drives the 5-min due pass, hourly job, nightly sweep from `SALE_RULE.since`, and CLI.
  Screens follow `sale_homes` from the date in `sale_rule_switch` (null: the old computation); where a home's share
  lands (the person's work by any of their logins, or their own money of the sale's day) is ONE pure function,
  `landShare` (`sale-rule-screens.ts`), shared by `homeCredit` on every screen and `saleHomeRowOf` in `sale_homes`.
- **Shifts**: rows with a stable id in `shifts` (`shift-rows.ts`); what a shift IS stays `chatter-shifts.ts`.
  The shift book (0469, `shift-book.ts`) is a cache of the same computation for the team's long reads (`shifts.work`,
  `chatter_visits`, written only by the shift-rows job and `cli.js shift-book:fill`), read behind `teamShiftsFromTable`.
  A writer of a fact a computed piece depends on (sends, hand-ins, the registry's schedule, logins, pages) marks the
  old days it changes (`markShiftBookDirtyDays*`): those days are computed live; old shifts are never re-planned.
- **What waits for a person**: a matter (`services/matters.ts`, table `matters`): opened and closed by its reason
  key, one writer per kind, closes itself when the cause is gone. No new list, counter or inbox beside it. An
  object's history goes to `object_events`.
- **A shift's report**: `services/shift-handins.ts` (tables `shift_handin_*`; a handed-in version is immutable, the
  newest is the report). Three doors, one service: Workboard's board «Отчёт» (`/workboard/report/:shiftId`), the
  extension (its fifth button opens the same board in a frame, `/workboard/frame/report`), an agent key «со слов»
  (`hub shift-report …`). Gengar's check after a hand-in is `…/agent/shift-reports/checks` (`review:shift_reports`).
  Behind the person's right `submits_shift`, which is on for the test team only until the owner's word. Sums only through
  `reportSums`; the ledger takes versions through `agentShiftReportsFeed` and accrues, Hub never does.
- **What people say about a sale**: claims, agreements and the owner's decisions (`services/sale-claims.ts`, tables
  `sale_claims`, `sale_owner_decisions`). They reach the rule as its inputs (`sale-homes.ts`), never around it; a
  claim alone moves no home. A colleague's sale written to oneself («Моя», «Пополам с …») is a take: it counts at once
  (owner, 2026-11-21), the colleague is told, not asked, and while it stands it reads as their agreement, so the home
  follows it; «Не согласен» (and the board's «Спор») is a dispute, the sale back by the rule until decided. One path:
  `settleTakeWithin`. A dispute of two board chatters on an unpaid day first waits the live `saleArbiterMinutes` (0: off)
  for Gengar's decision (`services/sale-arbiter.ts`, `hub sale disputes|verdict|announce`), hidden from the decider until
  then; either side's appeal («Не согласен: владельцу») takes Gengar's decision to the decider, both payouts held. A take on a sale the colleague's report of an already paid day counts is the owner's at once
  (`escalated_why = 'paid'`): the money is out, nothing moves by a word alone. Because the home follows it, the sale changes sides in both drafts while the take can still be
  undone: a settlement settles a draft's line whatever the line counts now (`draftLines`), and the taker's word lives
  in the claim, written back to their line on a dispute. Hub is their only home: what the chat agent records «со слов» comes through
  `services/sale-decisions-door.ts` (`hub sale decide|ask|…`), a decision on a known sale through the owner's own path
  (`applySaleDecision`), its cancel through `cancelSaleDecisionApplied`; the ledger reads them from Hub and writes none.
  Whoever writes whose a sale is (a decision made, replaced, cancelled or tied; an agreement) or a report's version
  from its draft takes `lockSaleSettlements` first in the transaction — then decisions and claims, then reports —
  reads there what it writes from, and never holds it across a call to the ledger.
  Open sale questions and disputes relevant to one person are selected by ONE selector, `services/payout-sale-blockers.ts`
  (`payoutSaleBlockers`), across all of their logins and working pages (access and relevance checked before any limit;
  unlinked questions surfaced to the owner): read by both Workboard's payout panel (`PayoutBrief`, visible even at zero
  balance alongside ledger's flags) and `hub sale questions --person`.
- **A sale's chain of money** (whose, shift, report, accrual, payout): one read, `services/sale-chain.ts`
  (`saleChain`, agents `agentSaleChain` / `hub sale-chain`), it computes nothing anew and says «неизвестно» when a
  source does not answer. Shown only by `SaleChainTrigger` (`packages/ui/src/components/SaleChain.tsx`): the sale's amount.
- **What stands between a day's shifts and its report**: `services/shift-report-notes.ts` (`shiftReportNotes`),
  on the one pairing of report lines with sales, `services/report-line-pairs.ts`. A report line names its sale by reference (an amount added by hand too: the ledger's
  `adds[].transaction_ref`). «Смены» and «Мои смены» show its named differences («не в отчёте», «в отчёте по
  словам», «в посте иначе»), never a second sum compared in a browser.
- **A custom order**: `services/custom-orders/` (table `custom_orders`, code `K-123`): one order from the fan's chat
  to the fan's hands. Doors: the extension's fan panel, Workboard «Кастомы», agents (`hub custom …`); ContentOps
  reads orders and reports files, it never closes one. Its checks (`custom-orders/checks.ts`) are the one writer of
  what waits about an order; who leads customs is `customsLeadOwner` (`custom-orders/readers.ts`).
- **Chargebacks and refunds**: one writer, `recordReversal` (`services/payment-reversals.ts`), under the page's money
  lock: one row of `payment_reversals` per platform event (0454; the owner's Telegram outbox rides it,
  `payment-reversal-alerts.ts`; «Ждут вас → Чарджбэки» `chargeback.review`, `payment-reversal-matters.ts`; the fan's badge,
  `chargeback-risk.ts`). The money is a `<sale>:chargeback` / `<sale>:reversal` row beside the sale, the sale's figures
  negated, written only when tied for sure to a sale that counts; the sale itself is never changed. Fansly names
  refunds only in its creator statistics: `fansly_refund_buckets` from the daily revenue rows (never the monthly),
  `unlinked` events with no money and local hints (`services/fansly-refunds.ts`, no request of its own); the owner ties
  one to a sale with `cli.js reversals link`. History, voiding, detection: `reversals backfill|detect|void`.
  Manual clawback decisions from chatters' pay and Workboard pots (0456): `reversal_deductions` (base mills only,
  optional note in `object_events` alone) and `pot_charge_absorptions` (`services/reversal-deduction-rules.ts`,
  `services/reversal-deductions-read.ts`, `services/reversal-deductions.ts`; owner-agent op `chargeback.decide`).
  Cutoff `REVERSAL_DEDUCTIONS_FROM = "2026-11-18"` (pots `>= max(2026-11-18, pots_from)`); `pendingOf` is the single
  selector driving `chargeback.review` (`needsDecision: true`), `PayoutBrief` blockers, pot holds, and Ledger's full
  snapshot (`GET /api/v1/agent/reversal-deductions`, `read:money`, `ETag`/304, `pending` without `fanName`).
  Lock order: `lockSaleSettlements -> [lockWorkboardPots] -> payment_reversals FOR UPDATE` (never under page money lock
  and never across Ledger HTTP); `voidPaymentReversal` cleans up deductions/absorptions in TX2 and the minutely sweep
  `reconcileReversalDeductions` recovers any missed cleanup.
- **A pot**: Workboard pots (`services/pots.ts`, pure formulas/routing/participants `pots-rules.ts`, K2 feed
  `pots-feed.ts`, tables `pots_switch`, `pots`, `pot_distributions`, `pot_distribution_parts`,
  `pot_distribution_changes`, `pot_distribution_feed_held`, 0443). Hub holds only base in mills (never pay or rates):
  a pot's balance is derived live from `sale_homes` (`home = 'pot'`, day >= `pots_from`) minus non-reversed
  `pot_distribution_parts` across ALL pots; `postPotDistribution` and `reconcilePotsOfDay` take `lockWorkboardPots`
  (strict lock order `settlements -> refresh_day -> pots`, never held across ledger HTTP). Distributions are immutable
  except reversing once (`reversed_at`, `reversed_reason`); the ledger reads them on
  `GET /api/v1/agent/pot-distributions/feed` (`read:money`). Before `pots_from` (or while null), deciding a sale into
  a pot checks coverage against the ledger and writes no Hub distribution; `pots:from` switches the cutover day
  (`--off` refused once any active distribution exists). A person reads their own share and the totals of distributions
  they shared in (`accountPots`, `services/pots-mine.ts`, any session, the narrow one too), current balances for pots
  they participate in today, and their expected share of unheld auto-post sales. Base mills only, never a colleague's
  code or line, never pay.
- **People's pay**: the ledger's. Hub only reads it (`ledgerGet`: a person's days, the payout calculation, checks,
  report days, the month card) and shows it; `payMillsOf` (`services/ledger-payouts.ts`) is the one conversion. Workboard
  pots hold and emit distribution base in mills while the ledger still computes pay from it. No pay number is computed in
  Hub, and none reaches a session that does not see it today.
- **A traffic source**: Hub's (tables `traffic_channels`, `traffic_contractors`, `traffic_channel_contractors`,
  `traffic_link_bindings`; one writer, `packages/db/src/repositories/traffic-bindings.ts`, the owner's CLI
  `traffic:*`): its contractor terms and link bindings with dates. What was paid to a contractor is the ledger's journal,
  read by the contractor's `ledger_names` (`services/traffic-payments.ts`), never stored or computed anew in Hub. A source
  without links is measured by its page's subscriber counter (`counter_page_id`, `daily_subscribers`).
- **What the server says to people in Telegram**: `services/people-messages/` (outbox `people_messages`). Two locks:
  the env token and the enabled kinds; a kind is a row in `packages/contracts/src/people-message-kinds.ts`. No other
  code sends a person a message; nothing about a fan goes into a personal message.
- **The menu and every screen's address**: ONE table, `packages/ui/src/screens.ts`, for the console and Workboard. A
  screen is a row there; an address that moved gets a redirect, never a second screen.
- **The groups of «Ждут вас»**: one table, `packages/contracts/src/waiting-groups.ts` (which group a kind is in, the
  group's title, order and tone). The Home's chips, the menu's number and the list are built from it; a new kind
  gets its group there (a test fails when one has none), never a second mapping on a screen.
- **What changed on Workboard, and what the api remembers**: one fingerprint of the database (`packages/db`
  `repositories/workboard-live.ts`, every 2 s and only while somebody waits), read by `services/workboard-live.ts`: it answers
  the long poll `workboardLive` / `shiftReportLive` with the topics THIS reader sees changed (`visibleTo`: a new source gets its
  topic and its rule there) and drops the api's memory. That memory is ONE, `app.memo` (`services/read-memo.ts`, the api
  role alone), entered through `remembered` only: no other cache of a Workboard read, never in a transaction, never in a
  service that writes money (ESLint holds it). Any successful write of the api drops it before its answer leaves
  (`api/own-writes.ts`). Four live switches, off until turned on: `workboardMemo`, `workboardLive`, `workboardBoot`,
  `workboardWarmReport`.
- **What Workboard's page comes with** (`workboardBoot`): one table, `packages/shared/src/workboard-boot.ts`: a screen's first
  reads by its address, letter for letter as the screen asks them; a screen that changes its first read changes its row (in
  dev the console names answers nobody asked for). The page is `apps/runtime/src/api/workboard-document.ts`: each answer is the
  route's own through `server.inject` with the person's cookie, never a service call; a ledger read never enters the table.
- **Sign-in**: `services/signin-handoff.ts`. Cookies are host-only; a session crosses names by a one-time code; a
  cookie-authenticated change is taken only from the console's and the team's names (`api/origin-check.ts`). Other
  services redeem a code with their own key (`signin:<service>`), they never get the session.
  ContentOps acts AS the signed-in person (its key + the person's grant) only through `services/person-door.ts`: one
  table of operations, each running the console's own service with that person as the principal.
- **The owner's agent door**: `services/owner-agent-door.ts` (one table, `OWNER_AGENT_OPERATIONS`, and what it never has,
  `OWNER_AGENT_NEVER`; arguments and answers in `packages/contracts/src/owner-agent.ts`). An `act:owner` key (0442: that
  capability alone, no page, `acts_as_user_id` a live owner; issued only by `cli.js owner-agent-keys:issue`, never on
  the dashboard; nobody's for another service) reaches `POST /api/v1/owner-agent/call` and nothing else, and is its own
  principal (`OwnerAgentPrincipal`: neither a person nor an agent). Every call: the reason (`x-hub-owner-reason`), the
  table, the audit row (`owner_agent.call`) before it runs, the strict arguments, then the owner's own service as
  `principalOfLogin(owner)`. Its reads are projections of what is stored (`readStored*` in `shift-handins.ts`: never
  `dueNow`); its writes name the key and the owner (`ownerAgentSettleBy`, `door: "api"` in `object_events`). A key of
  `OWNER_AGENT_NEVER` anywhere in a call's arguments, or a step it never takes (a custom's payment, unpay, paid_word,
  cancel), is 403 before the schema (`ownerAgentNeverIn`). A service whose door check is a cookie session
  (`requireSessionUser`) gets a `…As(app, principal)` beside it for the door (custom-orders). The CLI is `hub owner …`
  with the owner's desk key (`~/.config/hub/owner-desk`, `HUB_OWNER_KEY`), never an agent's. A decision with `decided_by_user_id`
  (Workboard or this door) is never changed through the bot door, the owner's Telegram id included.
- **Whose an agent key is**: the agent person it is linked to (`person_agent_keys`, one writer: `insertPersonAgentKey`
  in `packages/db/src/repositories/people.ts`). An agent holds ONE live key at a time: the services (ledger, TaskIndex,
  ContentOps) learn only the agent from Hub (`agentKeyIntrospect`) and give a key that agent's rights, so a second
  key of the agent would carry them too. A key no agent holds (a reporter, a mirror) is inactive in the services.
  A key's pages and capabilities change in place; a new key is issued only AS THE REPLACEMENT of the live one
  (`replaceAgentKey`, `agent-keys:replace`): the same pages and capabilities, and the old key ends itself 24 hours on
  (`agent_keys.replaced_at`: no slide). The pair stays equal: neither changes in place while both live.
- **Pages agents write for people**: agent reports (`services/agent-reports.ts`, `hub report put`).
- **Connection diagnostics** (why a person's computer loses Hub or OnlyMonster's photos): `services/client-connectivity.ts`
  (0482: tickets `CGD-…`, reports kept 30 days, never a source of shifts, pay or sanctions). ChatGoose Doctor's door is
  `/api/v1/diag/*`, a ticket's alone; the extension's is `/client/connectivity-*`, its narrow token's alone; the owner
  reads in «Система → Разработчик → Связь и обрывы» (`client-connectivity-console.ts`) or with `cli.js diag:*`,
  `connectivity:*`. The report's shape is `routes-connectivity.ts`; it is drawn by `packages/ui/src/console/report/`, which
  the Doctor's build copies whole: it imports `react` and itself alone (ESLint holds it). The Doctor is a Go program in
  `tools/connection-doctor` (its own README and lockfile, outside the workspace, CI job `doctor`). VPN probe keys
  (`connectivity-vpn-probe.ts`) are derived the same way in Go: a change breaks the vectors in its test on both sides.
- **Whether routines and copies work**: «Система → Состояние» (`services/system-state.ts`, tables `system_routines`,
  `system_copies`): a reporter sends its whole list (`write:system_state`, the Mac's is `scripts/system-state/`), Hub
  adds its own schedules and judges; a problem is a matter.
- **The test realm** (the test team on production, 0414): a model and a person can be test (`models.is_test`,
  `people.is_test`); a page is test through its model, a login through its person. Live principals (the owner, chatters,
  every agent key), feeds, checks and the owner's numbers never see it; a test principal sees only it; `t-owner` may call
  only `SANDBOX_OWNER_OPERATIONS`. The wall is decided in `services/sandbox/realm.ts` (the principal's realm, the object
  check `requireSameRealm`) and `packages/db/src/repositories/realm.ts` (the SQL conditions); a read that lists without a
  page scope names those conditions, "all" pages means the live agency, and a background pass that mixes rows by a day,
  a week or a role works on the live realm (or keeps the realms' keys and owners apart). Proof:
  `tests/sandbox-realm-wall.integration.test.ts` (every read, before and after) and
  `tests/sandbox-realm-background.integration.test.ts`. Seed: `cli.js sandbox:seed [--scenario shift customs matters]`
  (passwords from `SANDBOX_PASSWORD_T_*`); removal `sandbox:remove` is the owner's word only. Nothing real is ever written
  under the test realm, and nothing of it ever reaches a platform, Telegram, the ledger or AI money.
  A stand-in page (0435, `pages.stands_in_for_page_id`) is a test page standing in for one live Fansly or OnlyFans page:
  the client bootstrap names the live page's platform account id (and the owner's ChatSpace binding) on it, the only way
  a real site account binds to the test realm in the released extension; its own `external_page_id` stays null, and its
  Fansly proxy is its live page's. Seed: `sandbox:seed --stand-in <liveLabel…>` (`test-<liveLabel>`; `shift` then writes
  its day there). A stand-in stores only the pulse and the board's own writes: what the extension reports of the real
  account (wallet sightings, send and note attributions, captures) is accepted and dropped, and a test login reads
  nothing of a real fan (`client-fan-marks.ts`).
- Lists in CHECK constraints (agent-key capabilities, person rights) are rewritten whole by every migration that
  widens them: at rebase take the union with main's. A migration's number must be above main's highest: the runner
  refuses a lower one once a higher one is applied.
- Copies of the data: none since 2026-11-17 (the owner turned the Mac's copies off and they were deleted), so a
  destructive change or a lost server disk has no rollback; turning them back on: `docs/runbooks/business-backup.md`.
  The Mac's push to agency-de (`/var/backups/agency-mac`) was retired on 2026-12-08: what lives only on the Mac has no
  copy either. The live PostgreSQL settings and their exact rollback: `docs/runbooks/postgres-settings.md`.
  Each deploy answers 502 to chatters' extensions for 2–3 seconds: batch merged work into one deploy rather than
  deploying every PR.

## Good to know
- What AI money went to (Hub's ledger, by feature/model/effort/window/chatter/page/key/branch, unit costs, dearest calls,
  setting changes): `ssh root@152.53.191.242 'docker exec agency-hub-api-1 node /app/apps/runtime/dist/cli.js ai:spend --from YYYY-MM-DD [--to …] [--json]'`
  (default: yesterday, Moscow). The owner's page: Деньги → Расходы → ИИ.
- Model questionnaires from gosling-agency.ru (public `POST /api/v1/model-applications`; sensitive personal data:
  read them on the server, copy them nowhere): `ssh root@152.53.191.242 'docker exec agency-hub-api-1 node
  /app/apps/runtime/dist/cli.js model-applications:list'`, then `model-applications:show <id> [--json]`; fillings
  in progress (last 24 h): `model-applications:live [--show <session>]`.
- Don't babysit long rollouts and update windows (`page-browser-update.sh`, an hour of watching): start it,
  then end the turn or do one background check later. No foreground SSH polling loops.
- `docs/` is in `.gitignore`: a new file there needs `git add -f`.
- `vitest run -u <file>` runs and updates the WHOLE suite: put the path before `-u`.
- Keep no decision or session logs; Decision numbers in comments are history, reading them is optional.
- Live Fansly for research — the agency's test model (`FANSLY_TEST_MODEL_*` in secrets.env) in a headless Firefox, from
  your own chat-extension worktree: `pnpm see:session --bare` (click anything; every request and socket frame with its
  body in `s.net` / `net.json`; chat-extension `tools/see/README.md`). The post flow taken there:
  `~/code/8-docs/2026-10-24-fansly-post-flow.md`. Its fans are real: a send, a publication, money — owner's «да» first.
