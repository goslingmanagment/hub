# Agency Hub

The agency's backend: Fansly and OnlyFans sync into Postgres, the API for ChatGoose, Workboard, ContentOps and agents,
the team's AI, and two web apps: Hub (`apps/dashboard`, the owner's) and Workboard (`apps/workboard`, everyone's).
Production is `agency-de` (`root@152.53.191.242`, `/opt/agency-hub`).

- Which file owns what, and the rules of sales, shifts, pay and sign-in: `docs/domain-map.md`. Read the row you touch.
- The whole system, every service: `~/code/SYSTEM.md`. Agents' doors: `docs/agent-doors.md`. Sync: `docs/runbooks/sync.md`.

## Run and see
- `pnpm install && pnpm dev`: `.env`, Postgres in Docker, migrations, API (:3000), worker, Hub at http://localhost:5173.
  Workboard beside it: `pnpm dev:workboard`, http://localhost:5191/workboard/.
- Screens on invented data, no Docker: `pnpm dev:demo` (http://localhost:5180), `pnpm dev:workboard:demo`
  (http://localhost:5190/workboard/). Role: `/__demo/role?as=owner|team_lead|chatter`. A new screen or API field gets its
  fixture in `packages/demo/fixtures/`.
- Seed, tokens, sample requests, AI without spending, more on the demo: `docs/runbooks/client-dev-hub.md`.

## Frontend
- Two apps (`apps/dashboard`, `apps/workboard`), one kit: `packages/ui`. A new look is a prop of its component, never a second
  component. Values of colour, size and radius live in `packages/look/src/tokens.ts`; the CSS is generated from them, the one
  Tailwind theme too (`text-14`, `text-ink-2`): a stock class (`text-sm`, `max-w-md`, `bg-blue-500`) draws nothing.
- CSS has layers: the kit is in `ui`, an app's sheets are in `components` and beat the kit whatever the selector. A rule that
  restyles a kit class for one screen is a missing prop of the kit.
- A file stands with its user: one screen's in its folder, two screens' in `shared/`, both apps' in `packages/ui`. No files that
  only re-export. ESLint holds the walls: app ↔ app, `packages/ui` → an app, Workboard's screen → another screen.
- Workboard's first files of screens are listed in `apps/runtime/src/workboard/screens.ts`: rename them together.
- `packages/ui/src/console/report` is copied whole into ChatGoose Doctor: `react` and its own `.js` files only, plain text.
- A sum stands only under the period and filter it was read for.

## Check
- `pnpm typecheck` (the whole repository in 4 s, TypeScript 7), `pnpm exec eslint <files>`,
  `HUB_TEST_POSTGRES=off pnpm exec vitest run <unit files>`. CI checks the types with TypeScript 6 and may find an error 7
  passed: `pnpm typecheck:ts6` (50 s) shows it here. A bare `tsc` is 6 too.
  `*.integration.test.ts` needs Docker: leave it to CI. `vitest run -u <file>` updates the whole suite: the path goes before `-u`.
- API contract changed: `pnpm contracts:generate`; a client takes the new SDK with `node scripts/vendor-sdk.mjs <its kernel-sdk>`.
  Rebase with `scripts/rebase-main.sh`: it regenerates the generated files instead of merging them.
- A released ChatGoose calls Hub with the SDK it was built with: what it uses only grows
  (`tests/client-sdk-compat.integration.test.ts`).
- Never `[skip ci]`: a main commit without a Quality Gate cannot be deployed.

## Deploy
- `scripts/deploy.sh` in the background: `origin/main` with a green gate. `--dry-run` shows what would go; after a
  `package.json` or lockfile change add `-- --mode full`. Nobody meets a 502 (a stand-in answers
  meanwhile), unless a migration has no `rollback-compatible` header: then 2–3 s. Open tabs reconnect: batch merged work.
- The page browsers and the ChatSpace tab deploy apart: `scripts/deploy-page-browser.sh`, `scripts/deploy-chatspace-browser.sh`.
- Migrations are forward-only, numbered above main's highest (the runner refuses a lower one). When the old image runs on
  the new schema, the header says `-- agency-hub:rollback-compatible — <why>`: a failed deploy then rolls itself back.
  A CHECK list is rewritten whole: at rebase take the union with main's.

## Dangerous
- The production database has no copy: what is deleted or dropped is gone.
- An outgoing Fansly or OnlyFans command gets one attempt; an unknown outcome is never retried by itself.
- At least 2 s between Fansly requests of one page. Platform requests go only through `apps/runtime/src/services/egress`.
- `observations` is the journal: platform data lands there first, and no schedule deletes it.
- Never run an image older than `435db0063cae`: it cannot read the `hot_zstd` rows (`scripts/deploy.sh` refuses it).
- The repository is public: no names, sums, keys or passwords in code, tests, docs or PRs.

## Rules that bite
- Writes have one source of truth: each object has one writer. Reads are free: projections, caches of anything (ledger
  answers too), first answers inside the page, a local copy in the browser (IndexedDB) are all fine, within the rights of
  the role signed in now. Only a decision about money, and what gets written, reads the source itself.
- Platform money is BIGINT mills ($0.001), AI spend is micro-USD, made only by `packages/shared/src/money.ts`. Accruals
  and payouts are the ledger's: Hub shows them and computes none.
- AI keys, prompts and AI spend live in Hub, never in a client.
- A migration that changes the columns of a table tracked for Workboard's rows calls `wb_track` again and names every column
  (`docs/domain-map.md`, Workboard's rows): one left out is a change nobody hears of.
- `packages/db/src/schema.ts` holds only the tables the query builder uses; the rest are defined by their migration.
- `docs/` is in `.gitignore`: a new file needs `git add -f`.
