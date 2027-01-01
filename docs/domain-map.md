# Domain map: what lives in which file

For whoever changes the code. What each thing is for people, and which service holds it, is `~/code/SYSTEM.md`; this page
adds the file that writes it and what breaks when you do not know it. A file's own header says the rest: read it first.
A path that does not start with `apps/`, `packages/`, `docs/`, `scripts/`, `tests/` or `tools/` is in `apps/runtime/src/services`
(`api/…` in `apps/runtime/src/api`). A change that moves a home updates its row here.

## Reads and writes

- **Writes have one source of truth.** Each object below has one writer; every door (screen, extension, agent) calls it.
- **Reads are free.** Build a projection, cache a ledger answer, put it into the page's first answers, keep a copy in the
  browser (IndexedDB, local-first). An answer cut to a person is kept under everything it depends on: the login (it decides
  the role and the pages) and whether the session is narrow. A copy in the browser goes when they sign out
  or their rights change.
- **A decision about money, and whatever is written, reads the database** (the ledger, for what is the ledger's), never a
  cache. ESLint keeps the rows (`workboard/rows-read.ts`, `workboard/ledger-read.ts`) out of the six services that write money.
- What is there to use: a screen's GET is `fromRows(app, principal, builder, query)` (`apps/runtime/src/workboard/rows-read.ts`),
  one answer of one moment. While this release has not computed a kind it takes, the answer is a 503 «Считаем, минуту» with
  `Retry-After`, never an empty one; a day before a kind's first simply has nothing. `fromRowsOr` has a plain count of the tables
  behind it, for the days before the screens count by the sale rule, and `fromLedgerRows` (`ledger-read.ts`) the ledger itself.
  A person's reports (`/api/v1/shift-reports…`) are never that 503 either, the tables tell them meanwhile: after a deploy that
  changes the rows an open frame of ChatGoose asks for its board once, and would lose it with what is typed on it.
  An answer of whole weeks that costs seconds may be held for minutes (`holdMs` of `runAnalytics`, `analytics-budget.ts`):
  «Продажи», the coverage, a closed shift's talk. Nothing else is remembered between two requests.
- **Workboard's rows** (migrations 0487, 0488, 0491, 0505) are how its screens are read. A write to a
  table under `wb_track` leaves a mark in `wb_dirty`, committed with it; two lanes in the scheduler process
  (`apps/runtime/src/workboard/lane.ts`: `chat` — messages, `work` — shifts and money) turn marks and moments (`due_at`) into
  rows of `wb_rows`, each lane under its own growing revision. What a row is made of is a kind (`kind.ts`, one file each in
  `kinds/`, listed in `registry.ts`): pure rules, no clock in the SQL, and only the tracked columns, for it reads as the role
  `wb_projector`. A build that computes a kind otherwise (`scripts/wb-rule-hashes.mjs`) computes its rows anew by itself. What
  the browser shares with it (who sees a row, its next moment, the cursor) is `packages/shared/src/wb`. `wb_rows` is written
  by the lanes alone (ESLint); whatever writes money reads the source tables, never these.
  - A full rebuild of `burst` finishes its own slices before any chat reads from the set. Source marks stay queued,
    then the last slice asks for one full pass of `pulse` in the same commit. Ordinary changes still travel in one step.
  - The first stage of `work` is the days of sales: `day-inputs.ts` says which days a mark of each table leads to, the lane
    asks for them, and `day-loop.ts` computes them beside it, a day at a time, by `refreshSaleHomesForDay` into `sale_homes`.
    Nobody else asks for a day: the worker's hourly and nightly passes are the net, and
    `wb_audit` says `missed_mark` of a day they had to change that no mark had asked for. `sale_home_refresh_due` is for a day
    asked for by name (a migration, a hand in the database). A new input of the sale rule needs its table in `day-inputs.ts` (`tests/wb-days.integration.test.ts`
    fails without it) and its columns under `wb_track` (the loop reads as `wb_projector` up to the first write).
  - A rule has one home: a kind calls what every other reader of the tables calls, from a pure module named in `kindServices` (`eslint.config.mjs`).
  - `person` — everyone of the registry, for their team; in their own row, `own`: «Начало» and the records of their teams.
    `teamPeople`, `teamRoles`, `accountStart` are made of it. A chatter in their first week has `newcomer`, for the owner and
    whoever leads them: «Начало» on the pages the reader sees, when they first worked (`teamNewcomers`, with the numbers of `shiftQuality`). Not in it, so read from the tables: what only Hub «Люди» shows (contacts,
    keys, notes, the owner's list) and where a person is paid: the row knows only since when it is written.
    The role reads `users.has_password`, `person_payout_details.written_at` and, every quarter of an hour, `wb_v_login_seen`.
  - «Ждут вас» is five kinds: `matter` (the open ones; what a matter with money saw is the owner's alone, in `owner_doc`),
    `matterCheck` (whether a kind's source answered, by timer), `waitingOrders` (paid and not given, while nobody leads
    customs), `question` (every one ever asked, and its swap for the pages' team) and `heldSend`. `GET /api/v1/matters` is read
    from the tables: the console and the agents' door show the closed ones and when each was last confirmed. Whoever has not
    signed in yet leads nobody: that is `users.has_password`, for the projector may not read the hash.
  - `sale` — one sale since the rule (`SALE_RULE_SINCE_DAY`) with all that is said of it: the home from `sale_homes`, each share's
    day (`share-days.ts`), the decision, claims, the reports that name it, a chargeback, the pot.
    Its page and whoever has a share see it; nobody's sale, and one not placed yet, the owner alone. How it was settled goes
    only to the page's lead and to those with a part in it. People are ids here: names are in `person`.
  - `moneyTask` — a question to the owner about money a row, theirs alone (all of it in `owner_doc`): «мимо площадки», sales
    nobody holds, decisions with no sale, chargebacks. `offPlatformPending`, `saleNobody`, `saleDecisionsUnlinked`,
    `reversalDeductionsQueue` are made of it, and `services/owner-money-tasks.ts` is their rule. What a chargeback
    comes to in pay is the ledger's live word: Hub adds it to the answer, no row has it.
  - `pot` — a row for the list of the pots (`all`), one a pot, one a pot's day: a tip writes its day and its pot, not all the
    pot ever gave. `potsList`, `potDetail`, `accountPots` are made of it. The owner sees the whole (`owner_doc`); anybody else
    their own lines, their part of what is to come, and the balance of a pot they are in today. A builder's null — a pot
    or a day the rows do not have (people are named only for the days still to be given out) — is read from the tables (`pots.ts`). The
    ledger's old pots come from the mirror, so an answer made of rows has them as of its last visit.
  - `ledgerPay`, `ledgerReport`, `ledgerQuestion` — the ledger's answers out of its mirror: everybody's month of pay (the
    owner's), a person's own (theirs, with the right `sees_own_pay`), a day of shift reports (the owner's; a person's own), the
    open questions (the owner's). A lead reads none. Hub accrues nothing here: `services/ledger-{pay,report,question}-rules.ts`
    read the answers for the rows and for a live one alike, a period is added up in micro-dollars and rounded once (`packages/shared/src/wb/rules/ledger-pay.ts`).
    What Hub cannot read, or cannot add up to the ledger's own sum, leaves the row without its field. Then, for a day before
    the mirror's and while the mirror lags, the GET asks the ledger itself (`workboard/ledger-read.ts`). Never of the
    rows: a payout's brief (until the ledger has given it the panel shows the person's rows, said to be a copy, without a button),
    a deduction's quote, whether a day is paid, one person's page for the owner, the month card.
  - «Реактивация» is four kinds of the lane `chat` (0511): `fanPulsePages`, `fanPulseList`, `fanPulsePreviews` are made of them.
    `pulse` — a fan of a page, one row for everybody: who they are, what `services/fan-pulse-rules.ts` decided, the chat's last
    line, and `tail` — another word whenever one of its last seventy lines came, changed or went: an open chat is read again by
    it, `version` is what the decision went by. What is a reader's own (whether the fan is talked to on another page open to
    them, who wrote last there, their own messages, the task in their hand) lies in it as ready answers, and `forViewer` takes
    one (`workboard/pulse-readers.ts`).
    «Диалоги» and «Сравнить» use the same moment and rows as «Спендеры». `services/fan-contact-signals.ts` keeps short
    excerpts behind the indicators separate from the existing queues. Only the reader's own rows supply order details.
    `fan_contact_entries` records corrections, assignments and personal marks by revision. A boundary and an assignment
    follow the model and platform fan across pages. Other notes follow the thread. `contactForViewer` removes other
    people's personal marks and withholds details from other pages outside the grant before any row reaches a client.
    `services/fan-queue-check.ts` checks a task again before sending. Consuming the lease reserves one attempt. A lost
    receipt stays unresolved and cannot put the task back in circulation. A condition on a task does not bind regular chat.
    The SQL gives moments (`pulseFacts`, `pulseMembers`, `pulseTasks`, `pulseTalks`), the pure `pulse…At(t)` beside it say what
    they mean at `t`: a new «not older than» goes there, or the row will not turn by itself. No row outlives the Moscow midnight.
  - `burst` — a page's texts sent to five chats within a clock hour, a row an hour: the fifth moves the rows of the four before
    it. Keep the hour even outside the 175-day tail. It can still describe the last message of a quiet chat or a previous
    personal turn. A transcript uses the verified hours in its own snapshot only when the rule matches and no inputs
    are waiting. Otherwise it counts from the archive and the unconfirmed socket. A post marks its previous and current
    goal in `ref2`. Look up only posts that had or have one, including links in old conversations.
    `pulsePage` — a page's figures, added up of what each fan's row left for it, the calibration as of the last Moscow
    midnight, the owner's «Контакт с базой» of thirty days with it (`contacts`: absent until every fan's row left its tries).
    For short shift, risk and answer queues, `named` gives this reader's members and ranks by the same masks as the count.
    A fixed row cannot join any of these queues by the clock alone (`shift` already passed `pulseOnShift` at scoring).
    The tab leaves this directory out of its persistent copy and receives it with the menu. It can show a complete short
    queue by key while the selected page loads for search, other groups and dialogues. A warning inherited from the input
    rows (`health.unverified[].inherited`) applies to both readings. A warning about the figures themselves, a rebuild or
    a stream that fell behind makes the tab wait for the full reading. A completed page settles which earlier keys
    still belong, up to the cursor its read started from. A tab may ask for queue rows first (`pulseRoster=1`).
    A null reading marks deferred details. An absent reading means there were none. For one complete page,
    `pulseThrough` names its cursor and `pulseBuild` the build of the actual rows, even in a tab kept across a
    compatible release. The server sends newer rows whole and may send just the reading for older
    rows. The tab joins only the same key and revision within the same reader, epoch, cut and build. A missing
    or incompatible row requires a full answer. Older tabs and the live stream still receive complete rows.
    `presence` — when the fans were last seen, every five minutes (`wb_v_presence`).
  - A Fansly message is in these rows from the socket on (`readDmLiveAhead`), an OnlyFans one from the archive; whether an
    OnlyFans chat is proven whole is `ofapi_message_coverage` against `wb_v_message_watermark`. A chat's
    history is in no row: `pulseHistory` reads it, the archive by its own ids and the socket's lines on the page they stand on.
  - `work` — a piece of a person's work, a shift or a look-in, by its login and its start: all there is to tell of it, since
    15.10.2026. `teamShifts` is made of it. The rule is `chatter-work.ts` for everybody. One going on keeps moments (the
    last action, since when it is silent) and its reader counts the minutes (`workAt`), so the clock writes nothing; it ends at its `due_at`.
    A late minute, a hand-in, a line of the schedule leads to every piece of that person it can reach, and a key no piece has goes.
    Whether its review has a note is told to the owner and to whoever leads a team.
  - `team` — a model's chat team with its schedule around today and who of it is on a shift, a row a model, for the owner and
    its lead. Who is late and which hours are nobody's are counted at the moment asked (`packages/shared/src/wb/today.ts`), so the row
    turns at a Moscow midnight alone. `workboardToday` is made of it, of `work`, of the word a report leaves to the next shift
    (`handover` of `reportCard`, for whoever was given a page of it) and of `custom`.
  - `shiftLive` — who waits for a person in their shift going on, by the rules of «Моя смена» (`shift-live-facts.ts`), theirs
    alone. Counted anew once a minute, as `shiftQuality` is; what is late at a moment, `packages/shared/src/wb/shift-live.ts`. It names fans: a page
    taken from the login changes it at once. `accountShiftLive` is made of it. Whether a page's events come is `wb_v_page_stops` (0515).
  - `workboardNav` is made of what its parts are; what no row has (`WbNavAside`: «Обучение», the rule's day, OnlyFans' switch)
    the server gives the builder as its question.
  - `shiftQuality` — a shift's numbers by page, one row beside each shift of `work`: a closed one as the job
    stored it (`shift_numbers`, 0512), one going on counted from its messages once a minute, at its login's own second. The count is
    `shift-count.ts` (the facts of a review in `shift-review-facts.ts`), what follows from the counted `packages/shared/src/wb/shift-numbers.ts`.
    `teamChatterNumbers` and `accountShiftNumbers` are made of it and of `work`. A Workboard tab that asks for `journal=1`
    gets a colleague's closed shift as the figures for all visible pages and the comparison for the reader's team pages.
    The document, the reads and the stream all filter the pages before summarizing. Personal and running shifts stay detailed.
    A sales card gets the selected person's parts to count a fan once across shifts. A norm over a subset of models asks
    by key for shifts that straddle the subset. At equal revision an exact row supersedes a summary and survives a replay.
  - The review of a closed shift is no kind: it costs a second, and a step of the lane may not. It is kept ready beside the rows
    (`shift_reviews`, 0517; `services/shift-review-ready.ts`), thirty days of them, made by the worker's `team.shift-reviews` with the very
    function that counts it on the spot, `computeShiftReview`. A late or deleted message makes it old in the step that takes its mark
    (`workboard/reviews.ts`); the rest it is made of (the work around, the sales and their homes, the fans' money in the shift, the PPVs bought since,
    the schedule, the rule) is asked anew at every reading, and whatever moved sends the reader to the computation. After a deploy of another formula all are made again, the newest first; till
    then the ones before it are given, shaped as the answer is now, unless the change moved `MAKING` there: whoever narrows who may
    see a review does. Never given: a review with a page not the reader's, one of an agent key, of a shift going on, of a look-in. A new input of `computeShiftReview`
    joins `standOf` there. The summary and the whole asked at once share one reading; the conversations are read for the whole alone. Held against the computation by hand: `cli shift-reviews:check`, which only reads.
  - `shift` — what a person wrote in a piece of their own work, beside its row of `work`, for them alone: messages, those with a
    price, the fans written to and who of them bought, what the words were written with. A fan is written to by a message they
    could see and not by one to a page of ours: `wroteToFanSql` (`packages/db/src/repositories/shift-sql.ts`), the one rule of the
    rows, of the shifts' numbers and of the statistics. `dayPage` — a row a page's day: how many
    sales it has and what they add up to in `transactions` themselves (the owner's), and one row, `rule`, of what the shifts'
    money is counted by: since when by the rule, whose each login is, since when it works; for whoever leads a team or was given
    «видит команду» of one, what its card says of it too (role, state, the pages it was given).
  - The shifts' money is counted in one place, pure, for the plain count and for the rows: `packages/shared/src/wb/sale-credit.ts`
    (whom a home credits), `shift-money.ts` (a team's shifts, what is outside them), `own-stats.ts` (a person's), `team-reports.ts`
    (the reports of a window); `money-rows.ts` and `team-money.ts` give them the rows. `teamShiftSales` and `teamShiftReports` are
    made so, and out of one window (`people-window.ts`) `teamPeopleSummary` (`people-summary.ts`: a line a person) and
    `teamPersonShifts` (`person-shifts.ts`: a login's card). Null — a day before the screens count by the rule
    (`sale_rule_switch`), a page or a login not this reader's — is counted from the tables. What the AI cost is in no row: the
    owner's column of «Команда» and the line of a card are a read of their own (`adminAiSpendLogins`).
  - `guide` — a person's estimate of a week as the job left it, theirs and the owner's. How the week goes against it (`weeklyPace`)
    moves with every minute, so it is in no row: `packages/shared/src/wb/rules/weekly-pace.ts` counts it at the moment asked.
  - A person's own journal (`accountShiftJournal`) and the shift going on (`accountCurrentShift`) have no kind: `own-stats-rows.ts`
    counts the statistics of every login of theirs of `work`, `sale` and `shift`, and `own-shift-rows.ts` pairs each shift with its
    reports (`ledgerReport`, `reportCard`), the one pairing there is. Counted from the tables: a login of nobody, days before the
    rule or before what the rows hold, and the journal also while the ledger's mirror stands still. Messages sent outside every
    piece of work are in no row, so they are missing from the rows' count of how one's messages were written.
  - `shiftReportNotes` has no kind either: a day's note is made at the moment asked of the shifts' money and of the report's sum
    in `ledgerReport` (`rules/report-note.ts`). A day with a breakdown saved in the ledger is paired line by line by the platform's
    references, which no row has: `services/shift-report-notes.ts` answers it from the tables. Whose a report is the rows know by the
    registry's code, that one only by a login of the same name.
  - A table that changes with every message and is read by a count once a minute is a `timed` input: its marks pass, the row
    follows by `due_at`. A kind whose row costs tenths of a second says how many a step may take (`atOnce`).
  - `report` — a shift and its report since the rule, kept as the facts (`readReportFacts`) every reader's report is made of
    (`reportFor`, both in `services/shift-report-read.ts`: a write's answer is made by the same two); `forViewer` cuts them for one. A
    shift merged into another is the other's key, one the reader has no page of is `closed`. `shiftReport` and `shiftReportCurrent` are
    made of it; the moment and the person's other shifts (`own` of their cards) are put in by `reportAt`, so no minute changes a row but
    a going shift's. It weighs up to a hundred kilobytes and is read by its key alone, when it is opened or the pointer comes to its link. Outside the rows: what the ledger says (the post seen, a gone report's day paid) and the pages whose
    browser brings nothing now — `services/shift-report-live.ts` puts them into the answer. A tab asks Hub for
    them only when the `ledger…` and `sourceHealth` rows do not tell (`apps/workboard/src/screens/report/beside.ts`). `contentHash`
    (`packages/shared/src/wb/content-hash.ts`) is what a signature would be put under: no command about money asks for it yet.
  - `reportCard` — what the lists say of a shift and its report, a few kilobytes under the same key, made of the row of `report`
    and of nothing else (`services/shift-report-row.ts`: `reportCardRowOf` keeps the facts, `reportCardRowFor` cuts them for one).
    Its `item` makes `shiftReportsList` and the journals, its `card` (`services/shift-report-card.ts`) `teamShiftReports`, cut to the pages of
    the reader's teams, wider than the pages a report is opened by. A list that lacks something of a report has it added here: no
    list reads `report`. A draft's sum is counted when the card is made and given to its person alone (`tests/wb-report-card.test.ts`).
  - The rows that only look around at a mark, and mostly stay as they were, are an input's `later`: computed once in some
    minutes for all the marks that led to them (`report-keys.ts`).
  - The auditor (`apps/runtime/src/workboard/audit.ts`, beside the lanes) computes every row anew for ever and compares: how
    often each kind, `WB_PACES`. A row that differs with no mark on its way is asked of the lane, the kind stops being
    «сверено» (`wb_kinds.verified`) until a whole pass begun after it finds nothing, `wb_audit` keeps the names of the fields, the
    owner gets one matter and one alert a kind (`services/workboard-matters.ts`). What a kind reads by a timer (a `view` input:
    the `timer` columns of `wb_tracked` are read no other way) waits for the row's moment; name the fields it `feeds`, or the
    whole row does. Once a minute it adds the last two weeks' `sale` rows up against `dayPage` (a day that does not add up for a
    minute is a mistake of `sale`), compares the triggers with `wb_tracked` and restarts the process when a lane is silent. What a screen may say of all this: `wbHealth`.
  - How long people wait for a screen: `cli workboard:speed --days 7`, by screen and by login, or `--by build`. A visible tab of
    the site tells it (`apps/workboard/src/app/speed.ts` → `workboardSpeed` → `workboard_speed`, 0518, 0550, kept 30 days): from opening
    the page or a press to a window without placeholders, or to the moment the person left (`left`) or a minute was over (`timeout`).
  - A read of the site (GET) is asked for again for up to six seconds while a deploy has Hub away: a refused connection, or a
    502, 503 or 504 that is nginx's and not Hub's own (`apps/workboard/src/shared/steady.ts`). What writes goes once; the rows and
    their stream ask again at their own pace.
  - How late the rows come, and what `wb_audit` took down meanwhile: `cli workboard:lag --hours 168` (`wb_rows.marked_at` →
    `computed_at`). A mark nobody takes for five minutes is the golden signal `workboard_{chat,work,day}_mark_age`.
  - Customs are four kinds: `custom` — an order as the lists show it, `customDetail` — its own page, read by its key, `finding` — a custom with
    no order, for whoever resolves it, `customBoard` — what the board has besides them, one row. All orders are there, however
    old; a list takes them by day, one that has not ended by the day `WB_CUSTOM_LIVE_DAY`. The days left, the burning and the steps a
    reader may take are the builders' (`packages/shared/src/custom-order-rules.ts`), so midnight changes no row. «Сверено» is read
    once a minute from `wb_v_system_routines` (0507). Who may be named the taker (`customOrderTakers`) and the list of changes
    (`customOrderChanges`) are read from the tables.
  - `source`, `sourceFan`, `sourceView` — «Источники»: the reviewed traffic sources, their members, a reader's stars and notes;
    `fanSources` and `fanSourceList` are made of them, the hold and the history are still read from the tables. A member's row
    is nobody's: who wrote today, who talks to them now and who took them are logins, and `forViewer` gives the reader their
    side of it. Looked at by timer, through the views of 0508: `sourceSync` (the walks, the ChatSpace tab, who was seen online),
    `sourceTexts` (the page's mass texts, hourly: which messages are evidence, and with them a row's `version`, so the
    hold and the history take these and not their own count), `sourceHealth` (whether a page's messages reach Hub: live, delayed
    or stopped, and since when; no screen shows it yet).
  - There is no switch: the projector always runs and the doors below always answer. The brake is `cli workboard:track off`: the
    marks stop, the rows stand still and the auditor says so.
  - **The doors** (`modules/client/workboard-rows.ts`, contract `routes-workboard-rows.ts`): `GET /api/v1/workboard/rows` — parts
    of one moment, cut to the reader; `/workboard/stream` — what changed after their cursor, SSE or one JSON answer of the same
    events; the page itself comes with the rows of its first screen and, for a «Сегодня» of one's own, how its owner arranged it
    (`api/workboard-document.ts`; `workboard/snapshot.ts` — the parts of an address by worth, and their limits). The page is in
    two parts of one moment: what the window shows, then what stands below it (`rest`), behind the script of the entry; a screen
    that begins to read more says so in `SCREENS`, else it opens with a request. Hub sends the page
    and the rows plain, nginx compresses them (brotli, `agency-site/deploy/server-nginx.sh`). `workboard/reader.ts` says
    whose rows a request gets: a session its person's, «глазами чаттера» that chatter's, ChatGoose's device what the screens of
    its frame are made of (`scope=narrow`, `narrowNeeds`: one answer, under a megabyte), an agent key none. A row leaves the server
    by `wireOf` alone. An explicit period read can take up to 4,000 rows or 4 MB on its first answer. A background
    `tier` can skip ranges, complete kinds and the exact money rule already received by the tab (`held`). Only the server's
    completed sets count, for their original users and pages. A holder's period never covers the team.
    `workboard/portions.ts` groups small key lookups for the document and the first warm journal. Ordered pages
    continue after the last key. `workboard/documents.ts` reuses immutable database rows within a pool only when
    the current snapshot selects the same key, epoch, revision and content digest. Visibility and `wireOf` run
    for each reader. Pulse contacts have their own bounded pool so a directory scan cannot evict the journal.
    Full reports stay outside both pools. A click on a custom order asks
    for the board and card together. On «Сегодня» the tab and the page use the same ordering and line counts
    for the inbox and orders to give. The second part of the page can prepare the cards linked from those lines.
    On a chatter's current week, «Мои смены» gives the personal journal first. Its second part brings the
    team week for the adjacent tab, reusing those rows in the subsequent background read.
    A journal with complete periods may take 4,000 rows or 2.4 MB in its first background answer. The first
    screen and continuations keep their own budgets. A sale is found on its purchase day and on every day a share
    was credited. The row has one key and is kept through its latest day. A change to the meaning of completed
    ranges increments `READ_SCHEMA` in `workboard/moment.ts`, separate from stored row schemas.
    Migration 0557 stores and indexes days and holders on the sale row. A personal tab requests its own journal
    before the team's receipts. A single-period chart still reads the preceding work
    for streaks. It counts only the sales and credits of the period shown. The journal keeps both periods' receipts
    even when the previous totals are unavailable. On the server, `extraReportSales` also
    reads purchases outside the usual interval from current hand-ins and delivered decisions, then resolves the homes.
    A delayed credit of a sale at the change of rule may need the old shift's settlement. The tab leaves it to Hub.
    A gap longer than the rule's waiting period splits a live computation into separate spans, each with its own shifts.
    The team's grid includes people from the preceding period even without comparison figures. Report cards alone
    can read just the shifts of the period shown and their overlap.
    «Зачтено отдельно» follows the credit day in each daily total and keeps the purchase time on the receipt.
    Personal sales match any login in the credited shares (`sale;holders=…`), once per transaction, on disk and in the tab.
    The separate field makes an older server reject the request before it can return a false zero. In journal mode
    HTTP and the stream send only the fields used for counting and display after the usual permission checks.
    The customs board reads open orders plus its rolling archive. Older orders are read by key.
    A new kind joins with one line in
    `workboard/depths.ts` (how much of it a tab holds from the start) or with its name in `WB_ASKED_KINDS`
    (`packages/shared/src/wb/types.ts`: nothing, a row is read by its key), and in `snapshot.ts` when a first screen shows it. A kind made of another's rows is whole no earlier than that one is, so a list
    says «Считаем» and is never a part of itself.
  - The stream is one per process (`workboard/stream.ts`): a notification only says «look», a reader's cursor and the changes are
    of one snapshot, so a lost notification or connection costs time and no frame. The same snapshot reads the revision
    of the grants and the latest time boundary crossed (`readWbAccess`, 0556). Count committed grant changes
    once per transaction, independently of commit order. A page or rows request checks the mark from before
    sign-in against that snapshot. The legacy order reads check the same mark and sign-in. The viewer carries
    current check and shoot assignments so a change can revoke access before the board catches up.
    A stream rechecks grants after a change in either lane or a minute passing.
    Each frame checks the sessions and devices of its readers together, even after losing a login's wakeup
    (`wb_viewer`, 0506). Ending one session leaves the other readers alone.
    Only the viewer under check waits. Each holds at most one frame, then catches up from its cursor.
    A mandatory check that fails transiently ends the connection for a fresh sign-in check before any more data.
    Whoever lost something is told so
    (`revoke`), forgets every row they hold, for a row of several pages or people is named by none of them, and asks for the rows anew.
    Whoever has more keeps the screen, and what they type there, until the new rows are here. A tab that was away compares its
    rights with the first answer's itself (`wbLostBetween`, `packages/shared/src/wb/viewer.ts`, the one rule of what is a loss).
    When Hub reports changed rights and this check fails, the tab drops its rows before retrying.
  - A tab that kept its rows since a visit before asks for no more than what changed: `rows?since=` is the stream's own reading and
    its own refusals (`changesSince`) as one answer, of every kind but `WB_ASKED_KINDS`, which are left out before they are counted: one
    recomputation of `pulse` is more rows than anybody is told of at once. `changes: null` — ask for everything.
    How a stored row is cut for its reader (`wireOf`, `forViewer`, `visible`) is no part of its revision: `cut` in every answer
    is the print of that code, made at the build (`wire` of `scripts/wb-rule-hashes.mjs`).
  - «What changed» for whoever does not listen to the stream (`workboardLive`, the released ChatGoose's `shiftReportLive`) is
    `workboard/live.ts`: the topics (`packages/shared/src/wb/topics.ts`) of the rows that changed for this reader since their cursor.
  - Whoever writes from Workboard sees their own write: the answer of every successful write waits up to 300 ms for the rows it
    changed (`workboard/own-write.ts`, in the api's common hook) and names the cursor they are in; so does one refused with 409,
    for what others changed meanwhile. No handler does anything for it. ChatGoose's device is answered so while it listens to the stream.
  - The ledger's answers for the rows are `wb_ledger_raw` (0490), kept by the scheduler (`workboard/ledger-mirror.ts`): it
    holds the ledger's `GET /v1/state` and reads the doors again when anything was committed there; `ledger-doors.ts` says how
    they are cut into scopes that put any period together. Every body is of one moment, `readWbLedgerHealth` says of which.
    The bodies hold rates and sums: they are neither logged nor served whole. Whatever pays asks the ledger itself.
  - What the ledger reads from Hub is told to it at once (`workboard/ledger-nudge.ts`, by the marks of the tables): a table
    that begins to change a feed of the ledger's is named there.
  - A row that fails keeps its last document and is tried each minute: `wb_audit` (`denied` — a column nobody tracks). So does a day.
  - By hand: `cli workboard:rebuild [kinds…]` (`day` — every day's sales); `cli workboard:track off` when the marks slow the
    writers, `on` computes all anew.
  - In a tab they are `apps/workboard/src/shared/rows` (`tab.ts` puts it together), in its memory: the page's
    `#wb-snapshot` (a page without one asks at once) and `#wb-rest`, one stream of changes, the rest loaded beside it. For the next
    opening the tab keeps one versioned copy of that memory in Cache Storage (`keep.ts`; not in the preview, nor in a frame): written when it is whole,
    then every ten minutes and when the tab is left; read only by a page of the same login, rights, epoch, `schema` and `cut`; and joined to
    the page's rows in one step with what changed since, so no screen shows it before Hub's word. A sign-out, a 401, `revoke` and
    `resync` for the rights or the epoch erase it, and a page of anybody else does. Erased, it is gone for every tab: each writes only into
    the cache it has opened itself. Without it everything is asked for. There is no other way:
    refused, the tab says so, goes on asking and shows «Повторить». A screen reads `useAnswer(builder, question)` in its
    `data.ts`: right to the moment and never of another period, so it has no query key, no timer and no «refresh».
    `useAnswerOrAsk(builder, question, query)` asks Hub where the rows tell nothing: a day before their first, the ledger's word
    on the spot, and the frames of a released ChatGoose (protocol 2), which have no rows. Before Hub a builder marked `alone` is
    asked for the period with nothing beside it: thirty days open at once and are compared with nothing until the days before
    them are the rule's too. What no row knows (a review, a conversation, the lists
    of «Фаны», «Обучение», settings) is an ordinary query; which change asks for it again is one table, `shared/rows/signals.ts`.
    The tab opens its saved copy during startup, decodes it after the first paint and checks changes with Hub.
    The background walk starts later. Before another portion it gives the foreground periods one second in
    total, including a month opened while the week is loading, then skips the days the tab has received.
    For overlapping periods the tab asks for missing days, protecting the whole requested period from eviction
    through its last portion even if the screen closes. A continuation reports its actual snapshot in `readAt`
    when it differs from the walk's first cursor. If a read outruns the stream, the tab joins intervening work
    changes (`since` with `workOnly=1`) before showing the sum. Concurrent reads can share this request.
    Unlike a saved copy, a live tab may hold details loaded by key. This read includes all visible work
    changes, so an order and its open details change together. A gap in chat history cannot force this read
    to restart. Only the stream advances its cursor.
    What is one press away may be asked for before it, one thing at a time and never in a hidden tab (`shared/quietly.ts`: the
    screens' code, the other tabs and periods of «Продажи»).
    A list of «Фаны» is one request: what its rows say and the counts beside them are in the list's own answer, and a filter picks
    before the page of the list is cut (`spenders.ts`, `reporting.ts`), never the browser out of rows it walked. The number of a fan's
    chat is the server's word too: `conversationRef` of his card and of his order. A finding without that reference
    asks `pageFanChatPreview` on opening. The newest visible chat and its messages come from one snapshot with the
    page's fan permissions. No messages or chat reference are added to the finding.
    A button that moves money takes `useMoneyOff()`: ten seconds without a word of Hub
    switch it off. A write's answer reaches its screen once the rows it changed are here (`RowsTab.wrote`, a second at most), so a
    mutation touches no rows; `hideRows` is for the few whose row Hub takes away in a later pass (a held send's matter).
    `holdRows` is for a write whose row plays its leaving: the screen stands as drawn until the write is answered (a customs step),
    or whose form is open over it («Отдать…» of a report's sale). What a link opens with and a tab does not hold is asked for when
    the pointer or the focus comes to it: `shared/rows/ahead.ts`.
  - ChatGoose shows «Отчёт», «Кастомы» and its two forms over the site in one document, `/workboard/frame/host`
    (`apps/workboard/src/host`, protocol 3; the extension opens it where Hub has `workboard-host-frame-v1`, else a frame per screen,
    protocol 2: `shared/frame/live.ts` and `shared/frame/poll.ts` are for them alone, and go with the last of them). It is made before any click, draws nothing until told (`ctx`) and never reloads between screens. A screen is the
    same component as in its own frame, with a channel, a cache and an address of its own; one that is not shown keeps what is
    typed and asks nothing. The rows come over the same port from the one stream of the extension (`shared/rows/framed.ts`); a
    kind a screen of it begins to read is added to `narrowNeeds`, or that read asks Hub. To see it: `/workboard/__report/host` of the demo.
  - A migration that adds a column to a tracked table (`select distinct table_name from wb_tracked`), or renames or drops one,
    calls `wb_track` for it again and names every column, tracked or ignored; a test compares them.

## Sales, shifts, reports, pay

| Thing | Written by | Know before you change it |
|---|---|---|
| Whose a sale is | `sale-rule.ts` (the rule, pure) → `sale-homes.ts` → `sale_homes` | Computed nowhere else. Whoever changes an input (a decision, a schedule, a page, a pot) asks for nothing: the mark of the row they wrote has its days computed within seconds (`workboard/day-inputs.ts`, Workboard's rows above). Where a share lands is `landShare` (`packages/shared/src/wb/sale-credit.ts`), and which day a decision or a report gives it, `share-days.ts`, for screens and rows alike. The ledger reads `sale-homes-feed.ts` |
| Claims, disputes, decisions | `sale-claims.ts`, `sale-decisions-door.ts` (said in chat), `sale-arbiter.ts` (Gengar's turn) → `sale_claims`, `sale_owner_decisions` | They are inputs of the rule, never a way around it. A person's «Моя» counts at once until disputed. A decision the owner or a team lead made in Workboard is not changed through the bot's door |
| What a shift is | `chatter-work.ts` (the rule, pure), read by `chatter-shifts.ts`; rows with a stable id in `shifts` by `shift-rows.ts` | Every read computes it from the minutes; Workboard's rows `work` hold the answer. A change of an old shift's facts (a late send, a hand-in, the schedule, logins, pages) reaches them by its mark, no writer does anything for it |
| A shift's review | `shift-review.ts` (`computeShiftReview`: one computation, for a shift going on, a closed one, the worker) over `one-answer.ts` (what its parts read alike, asked once) | Everything it reads, the reader's rights too, is one moment: `withReadSnapshot` (`packages/db/src/read-snapshot.ts`), one `now`. The messages come as they are stored (`repositories/page-messages.ts`); what is a broadcast, a mailing, a repeat, a chat of the shift is told of them in one place, `repositories/shift-messages.ts`, for the review, its numbers and the live panel. Whatever is written on the way (an agent's audit) goes outside the snapshot: it only reads |
| The kept rows of a going shift's pages | `repositories/page-tape.ts` (the process' memory), `tape_marks` (0552: triggers of `message_archive` and `client_send_attributions` write which hours a statement touched) | Kept are the two tables' rows alone, never a right, a sum or an answer, and never on trust: each review asks in its own snapshot what was touched by transactions the kept rows have not seen, and reads those hours anew. No trigger, no table — by the rows' `ctid` and `xmin`. What a chat says by itself is kept with its rows (`shift-review-chats.ts`); repeats, open waits, money and rights are told every time. A closed shift and the worker keep nothing |
| A shift's report | `shift-handins.ts`, `shift-report-draft.ts`, `shift-report-board.ts`, read by `shift-report-read.ts` → `shift_handins` | A handed-in version never changes; the newest is the report. Sums only through `reportSums`. A person hands in with the right `submits_shift` |
| What is due on a report: the check, «Подтвердите» after 10 minutes, the signature, a take still asked | `workboard/deadlines.ts`: the scheduler's leader every 3 s, each write on the board for its own report; the worker's 10-minute pass is the backstop | A GET writes nothing (`tests/read-only-gets.integration.test.ts`): never move a report from a read. The three may meet on one report, so every step decides again under the lock. The ledger gets 5 s, outside every lock |
| Report lines against sales | `packages/shared/src/wb/rules/report-line-pairs.ts`, a day's note of them `report-note.ts` beside it, read by `shift-report-notes.ts` | One pairing, by the sale's reference. Screens show the named difference, never a second sum |
| A sale's way to a payout | `sale-chain.ts` (reads only) | Says «неизвестно» when a source does not answer |
| What holds a payout | `payout-sale-blockers.ts` | One selector for Workboard and `hub sale questions --person`: all logins and pages of the person |
| Pots | `pots.ts` (writes), `pots-books.ts` (what a pot holds, whose it is on a day), `pots-rules.ts` → `pots`, `pot_distributions`, `pot_distribution_parts` | Base in mills, no pay and no rates. The balance is derived, not stored. A distribution is reversed, never edited. Days before `pots_from` (2026-11-28) are the ledger's. The ledger reads `pots-feed.ts` |
| Chargebacks, refunds | `payment-reversals.ts` (`recordReversal`), `fansly-refunds.ts` | The sale stays as it was; a negated row beside it counts only when tied to it for sure. Fansly names refunds only in the daily statistics buckets |
| Deductions for them | `reversal-deductions.ts`, `reversal-deduction-rules.ts` | Only on the owner's decision; the ledger takes the whole snapshot |
| Accruals, payouts, debts | the ledger | Hub asks with `ledgerGet` and converts with `payMillsOf` (`packages/shared/src/money.ts`). Hub computes no pay; its mirror of the ledger (`wb_ledger_raw`) is for screens alone |

**Locks**, always in this order: `lockSaleSettlements` → the day's refresh → `lockWorkboardPots` → `payment_reversals FOR UPDATE`.
Whoever writes a decision, an agreement or a report's version takes `lockSaleSettlements` first in the transaction and reads
under it what it writes from. A press that says what the person saw (`expectedContentHash`, `expectedLineHash`:
`packages/shared/src/wb/content-hash.ts`) is compared there too, with the tables and never with `wb_rows`: another report,
line, pot or chargeback is a 409 and nothing is written. Never hold a lock across a call to the ledger, and never take `lockSaleSettlements` under a
page's money lock.

## People, sign-in, keys

| Thing | Written by | Know before you change it |
|---|---|---|
| People, logins, rights, schedule, pay terms | `people/` → `people`, `person_*` | A login is not a person (`person_logins`). Never rename `users.username`: scripts outside match by it. Pay terms are the owner's alone; where a person is paid, the person's and the owner's |
| Sign-in across names | `signin-handoff.ts`; `api/origin-check.ts` | Cookies are host-only; a one-time code carries the session. An old address gets a row in `packages/ui/src/old-addresses.ts` and a redirect, never a second screen |
| ContentOps' sign-in and actions | `contentops-signin.ts`, `person-door.ts` | It acts as the signed-in person; a new operation is a row of `person-door.ts`. A content manager opens nothing else of Hub (`content-manager-operations.ts`) |
| Agent keys | `insertPersonAgentKey` (`packages/db/src/repositories/people.ts`) | One live key an agent; the next one is issued as its replacement: `docs/agent-doors.md` |
| The owner's agent | `owner-agent-door.ts` | A table of operations; `OWNER_AGENT_NEVER` lists what it never gets |
| Who may call what | `auth` of each route in `packages/contracts` | `docs/identity-rights-matrix.md` |
| `models.is_test`, `people.is_test`, `pages.stands_in_for_page_id` | nobody | The marks are unused, and CHECKs (0486) refuse a row that sets one |

## Work

| Thing | Written by | Know before you change it |
|---|---|---|
| What waits for a person | `matters.ts` → `matters` | One writer per kind; closes when the cause is gone. A new kind gets its group in `packages/shared/src/waiting-groups.ts`; whom one waits for and the number are `packages/shared/src/wb/rules/waiting.ts`. History goes to `object_events` |
| Questions, swaps | `team-questions.ts` → `team_questions` | Who decides is `deciderOf` (`team-rules.ts`) at the moment of reading, not whom it was asked of; who reads one is `packages/shared/src/wb/rules/question.ts` |
| Custom orders | `custom-orders/` → `custom_orders` | `custom-orders/docs.ts` says what an order is, for the board and for Workboard's rows; `packages/shared/src/custom-order-rules.ts` — the rules every door shares. `custom-orders/checks.ts` opens what waits; `custom-orders/leaders.ts` says whose step it is. ContentOps reports files, Hub closes the order |
| Screens and menus | `packages/ui/src/screens.ts` | A screen is a row: product, address, who sees it |
| Traffic sources | `packages/db/src/repositories/traffic-bindings.ts` (`cli.js traffic:*`) | What was paid is read from the ledger by `ledger_names` (`traffic-payments.ts`) |
| Telegram messages to people | `people-messages/`, kinds in `packages/contracts/src/people-message-kinds.ts` | Off until both the token and the kind are on |
| Pages agents write | `agent-reports.ts` (`hub report put`) | A page of the section `learn` reaches the team after the owner approves it |
| Routines and copies | `system-state.ts`; the Mac's reporter is `scripts/system-state/` | A problem becomes a matter |
| Connection reports | `client-connectivity.ts`, `client-connectivity-console.ts`; the program is `tools/connection-doctor` | Never a source of shifts or pay. `packages/ui/src/console/report` is copied whole into the program: `react` and its own files only. The VPN keys are derived in Go too (`connectivity-vpn-probe.ts`) |

## Platforms, capture, AI

- **Pace and sends.** The pause between a page's requests is 2 to 60 s, set by the owner. A send, a post or a page change gets
  one attempt. The one exception is a part of an upload: its PUT goes to S3, not to Fansly, up to 3 at once and 3 tries each
  (`part-lane.ts` in `apps/runtime/src/sync/engine`, `uploads.ts` in `apps/runtime/src/sync/fansly/publish`). What the site does
  when it posts: `~/code/8-docs/2026-10-24-fansly-post-flow.md`.
- **Capture.** With `captureEngineCasMode = pointer_only` (production) the sync engine's larger `observations` rows have no
  inline payload: the body is a `hot_zstd` object. To step back, set it to `off`: new rows are inline again, written ones stay
  readable. Never go back to an image older than `435db0063cae`.
- **Avatars.** `packages/db/src/repositories/avatars.ts` alone writes `avatars` (0551): a row a fan, a row a page of ours, one
  small WebP in it. What was seen later wins; only a whole profile that says «no picture» takes one away, an account left out
  of an answer never does. Fansly: the sync reads the address in the lookup answers (`sync/fansly/lib/fan-avatars.ts`) and
  `avatar.fetch` downloads it when the page has nothing urgent; the address is signed, so it lies sealed in the work's
  secret and nowhere else. OnlyFans: the public address is in the profiles Hub reads anyway, `avatars/worker.ts` downloads it through the
  page's exit, and makes the pictures of both. `GET /api/v1/avatars/:key` gives one to whoever reads its page; the key is random and never
  changes its picture. The rows `page` and `pulse` carry the key, `pulse` only while the page sees the account; a new
  picture moves the row of its fan or page and no other. ChatGoose's frame has no cookie and shows the letter.
- **The message archive.** `projections/message-archive.ts` copies `message.*` events into `message_archive`, a page of events and
  its watermark in one transaction. `message-archive-wake.ts` runs it when events are appended; the minutely sweep catches what
  that missed. The table's writers take `lockMessageArchiveWriters`: after the chat and `domain_event_seq`, before the first
  archive row. A Postgres notification is heard through `pg-listen.ts` and is only a hint: it may be lost.
- **AI.** What a person asks for goes through the gateway (`ai-gateway.ts` and its parts beside it,
  `docs/ai-gateway-contract.md`): keys, prompts, spend. Photos in chats are described by `ai-media-describe/`
  (`docs/runbooks/ai-media-describe.md`), voice notes are made by `voice-notes.ts`.
- **Failures.** Codes, retries, incidents and alerts: `docs/error-handling.md`.

## On the server

`ssh root@152.53.191.242 'docker exec agency-hub-api-1 node /app/apps/runtime/dist/cli.js <command> --help'`

| Question | Command |
|---|---|
| What AI money went to | `ai:spend --from YYYY-MM-DD [--to …] [--json]` (yesterday by default) |
| A live setting | `config get <key>`, `config set <key> <value> --note <why>`, `config clear <key> --note <why>` |
| Whose sales, computed again | `sale-homes:refresh` |
| Chargebacks and refunds | `reversals detect`, `reversals link`, `reversals void` |
| Models' questionnaires | `model-applications:list`, `model-applications:show <id>`, `model-applications:live`. Personal data: read on the server, copy nowhere |
| Connection reports | `connectivity:list`, `connectivity:show`, `diag:list`, `diag:issue` |

Copies of the data: none (`docs/runbooks/business-backup.md`). PostgreSQL settings changed online and their rollback:
`docs/runbooks/postgres-settings.md`.
