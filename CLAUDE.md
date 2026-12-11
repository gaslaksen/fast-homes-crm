# CLAUDE.md

Guidance for Claude Code (and any AI agent) working in this repository. These
rules apply to every change. Read them before editing.

## What this is

Dealcore (package name `fast-homes-crm`) is a property wholesaling CRM with
AI-assisted texting, lead scoring, and comps. Monorepo built with pnpm and
Turborepo.

- `apps/api` NestJS backend (TypeScript, Prisma, PostgreSQL)
- `apps/web` Next.js 14 frontend (App Router, Tailwind)
- `packages/shared` shared types and utilities
- `apps/mobile` standalone Expo app, excluded from the workspace, ships via EAS

## Stack

- DB: Prisma ORM + PostgreSQL
- Queue: BullMQ + Redis (drip sequences)
- SMS: Twilio (the SMS provider)
- Email: Mailgun (inbound + outbound)
- AI: Anthropic Claude via `@anthropic-ai/sdk`, key `ANTHROPIC_API_KEY`
  (`claude-haiku-4-5` for extraction, `claude-sonnet-4-5` for drafts)
- Voice AI: Vapi, plus a Twilio browser dialer
- Comps: RentCast (primary), ATTOM, ChatARV, placeholder fallback

## House rules (do not break these)

1. **No dashes, anywhere.** Never use em dashes or en dashes in code, comments,
   commit messages, PR descriptions, or docs. Use a plain ASCII hyphen or split
   into two sentences. No exceptions.

2. **Schema changes require a migration file.** If you edit
   `apps/api/prisma/schema.prisma`, generate and commit a Prisma migration
   (`pnpm db:migrate`). Railway runs `prisma migrate deploy` on every deploy,
   which applies migration files but does NOT diff the schema. A schema change
   without a committed migration silently no-ops in production, drifts the DB,
   and crashes lead queries.

3. **Hand-written migrations use the `@@map`'d snake_case table name.** For
   example `model Lead` maps to table `"leads"`, so write
   `ALTER TABLE "leads"`, never `ALTER TABLE "Lead"`.

4. **Verify before changing.** Research the existing code, propose the change,
   confirm, then implement. Do not guess on anything touching live leads,
   messaging, or the database.

## Deployment

- Branch `master` auto-deploys. Merging to `master` IS a production deploy.
- API deploys to Railway (Dockerfile at `apps/api/Dockerfile`); Postgres and
  Redis are Railway services. Prod API is served at `https://api.mydealcore.com`.
- Web deploys to Vercel.
- Work on a branch, open a PR against `master`, get it reviewed, then merge.
  Never push directly to `master`.

## Customer copies

- Each paying surplus customer runs its own copy of Dealcore (owner,
  2026-12-09): its own Railway project, database, Redis and Vercel app, set
  up from `apps/api/scripts/customer-setup/` (README, `setup.ts`,
  `check.ts`). Every merge to `master` deploys to every copy, so a migration
  reaches all of them.
- A copy pulls only the county feeds it pays for:
  `SURPLUS_FEED_COUNTIES` on its Railway service. Unset means every county,
  which is only right for the owner's own copy. Never hard-code Quick Cash,
  D.I.G. Deeper, their numbers or domains: a customer copy has none of them.

## Local development

```bash
pnpm install
docker-compose up -d      # local Postgres + Redis
cp apps/api/.env.example apps/api/.env   # then fill in secrets
pnpm db:migrate
pnpm db:seed
pnpm dev                  # api :3001, web :3000
```

`apps/api/.env.example` is the authoritative list of environment variables.
Missing integration keys degrade gracefully (the app logs a warning and disables
that feature). Set `SMS_TEST_MODE="true"` locally so testing never texts a real
lead.

## Messaging systems (these overlap, be careful)

- `sendInitialOutreach()` in `apps/api/src/messages/messages.service.ts` sends
  the first message to a new lead.
- Drip service (`apps/api/src/drip/drip.service.ts`) runs the CAMP question
  sequence over BullMQ. Its `handleReply()` yields to auto-response when
  `lead.autoRespond` is true.
- `sendAutoResponse()` in `messages.service.ts` sends the context-aware
  follow-up after an inbound message.

When `autoRespond` is true, inbound handling cancels any pending drip job before
auto-responding, so the two systems do not both message the lead.

## Key files

- `apps/api/src/messages/messages.service.ts` core messaging
- `apps/api/src/scoring/scoring.service.ts` CAMP scoring, AI extraction, drafts
- `apps/api/src/drip/` drip sequence management
- `apps/api/src/leads/leads.service.ts` lead CRUD, schedules initial outreach
- `apps/api/src/webhooks/webhooks.controller.ts` provider webhooks
- `apps/api/prisma/` schema, migrations, seed

## Traps that have broken production before

- **The web app never imports `@fast-homes/shared` at runtime.** Vercel runs
  `pnpm --filter web build` (plain `next build`) and `packages/shared/dist` is
  never built there, so a runtime import fails the deploy while every local
  check passes. Copy the helper into `apps/web/src/lib/` with a "keep in step"
  comment pointing at the original. `import type` from shared is fine. To see
  the build the way Vercel does, move `packages/shared/dist` aside, run
  `pnpm --filter web build`, then move it back.
- **`next build` lints, and an ESLint error fails the Vercel deploy.** Run
  `npx next lint` from `apps/web` before any web PR. Escape apostrophes and
  quotes in JSX text (`&apos;`, `&ldquo;`, `&rdquo;`). Existing warnings are fine.
- **New account-wide writes go on the audit log.** Tag a settings, team,
  company, campaign, bulk or delete route with `@Audited` (see
  `apps/api/src/audit/audited.decorator.ts`); give it `load` for before and
  after, and `leadIds` so a delete keeps the names. Opt-outs and sign-ins
  record through `AuditService` directly. It is shown on Settings >
  Activity Log and kept forever.
- **Removed teammates are `users.deactivatedAt`, not deleted.** Anything that
  lists teammates to ring, email, push or count must filter
  `deactivatedAt: null`. Name lookups for history keep them. The auth guard
  re-reads the user every 30 seconds, so do not trust role or account from
  the token alone. Everyone works as an admin (owner, 2026-12-08): do not add
  role restrictions.
- **Every new Nest provider needs its own `@Injectable()`**, subclasses
  included (for example a county adapter extending `RealTdmAdapter`). Without
  it the API crash-loops on boot. Jest and `tsc` do not catch this.
- **Pipeline board buttons.** In
  `apps/web/src/components/pipelines/pipeline-board.css`, `.dc-board button`
  strips border, background and color. Write new board button styles as
  `button.dc-whatever`, never a bare `.dc-whatever`.
- **Calendar dates.** Railway runs in UTC, so a date-only value stored at
  midnight UTC shows a day early in Eastern. Default date inputs with
  `todayLocal()` (`apps/web/src/lib/dates.ts`) and display midnight-UTC days
  with `fmtDay()` (`apps/web/src/components/pipelines/format.ts`). Store picked
  days at noon UTC with `calendarDayToDate()` (`apps/api/src/surplus/surplus.util.ts`)
  only when no day-count math depends on midnight.
- **There is no `railway.json`.** Railway stopped reading Config as Code on
  2026-12-01, and both files were deleted. The API's build and start live in
  Railway's own service settings (Dockerfile `apps/api/Dockerfile`, start
  command that runs `prisma migrate deploy`), which
  `railway environment config --environment production --json` shows.
  `.railway/railway.ts` describes the same settings as Infrastructure as Code
  (partial export named `fast-homes-api`, its own `package.json` with
  `"type": "module"`). Do not add a `railway.json` back. Never run
  `railway config pull`, `config init` or `config apply` without the owner's
  go-ahead: a config file without the partial export deletes every resource it
  omits, Postgres and Redis included. The API service's Root Directory stays
  empty.

## Merging and checking a deploy

- Merge a PR with `gh pr merge N --merge` once CI is green, then confirm with
  `gh pr view N --json state,mergeCommit`. GitHub auto-merge is off on this
  repo. Never merge by checking out `master` locally and pushing.
- A merge does not prove a deploy. Railway has silently skipped merge commits,
  and a failed deploy leaves the old build serving, so `/health` answering 200
  proves nothing. Check
  `gh api repos/gaslaksen/fast-homes-crm/commits/<sha>/status` (context
  `dealcore - @fast-homes/api`) or hit a route the new code adds. The fix for a
  skipped deploy is "Deploy latest commit" in Railway, not "Redeploy" (which
  rebuilds the old commit).
- Production API writes need a real signed-in token whose user has an
  organization. Always read the response status. Prefer the app's own buttons
  to hand-made API calls against prod.

## Business rules (owner's decisions, do not change without asking)

Surplus funds (Florida overages):

- The workable window is day 110 to day 365, counted from the notice date (the
  sale date when no notice has been read). Anything that spends money or puts a
  claim in front of the team respects it (`SURPLUS_EARLY_DAYS`). One owner
  exception, for letters only: the board's Letters tab shows A and B Tier
  cases from day 50 to day 330 after the SALE so letters go out early and
  keep going out (`apps/api/src/surplus/surplus-letters.util.ts`, widened
  from 110 to 150 on 2026-12-08 and to 330 on 2026-12-09). The tab does not
  filter on a living claimant or a verified address; the team checks those.
  Calling still waits for the workable window.
- Every paid lookup goes through one gate, `traceCriteria` in
  `apps/api/src/surplus/surplus-skiptrace.util.ts`. No lookup when someone
  else's claim is pending, the claim is assigned or paid out, the notice is
  over a year old, or the county lists the claimant as dead (estates get the
  estate search instead). Relatives: only the spouse and likely children.
- Every outreach path goes through one gate, `outreachCriteria` (case rules
  alone: `caseOutreach`) in `apps/api/src/surplus/surplus-outreach-gate.util.ts`.
  It refuses a pending competing claim (unless rated B), closed or Dead,
  past day 365 or day 340, before day 110 (letters to A/B from day 50 after
  the sale), a hold, the dead claimant and an opt-out. Signed cases and the
  clerk are never refused. Drips, letters and cadence tasks are blocked; a
  send by hand is only warned. A drip waits on a claim, a hold or the
  window and resumes by itself; any other refusal pauses it.
- BatchData and Endato are dropped. The IDI batch (export CSV, upload at IDI,
  import the results) is the only skip trace.
- Claude web searches (social profiles, obituaries) run only when a person
  clicks for them, never on a pull or cron. Obituary search costs money and is
  capped by `OBITUARY_MONTHLY_BUDGET`. Bots never send social messages.
- Drip wording never promises funds, never states an amount, and never says
  or hints where the money is held (no county, clerk or deadline countdown).
  Telling them lets the claimant file without us. Never add a drip merge
  field for the amount, a share, the county or days left. A save refuses any
  merge field not in `DRIP_MERGE_FIELDS`
  (`apps/api/src/campaigns/campaign-merge-fields.util.ts`).
- Drips enroll per person (`CampaignEnrollment.heirId`, null means the
  claimant). A reply from anyone on the case stops every drip on it; STOP opts
  out only that person. Any new send or opt-out path must handle heir
  enrollments, not assume `lead.sellerPhone`.
- A relative (any case person but an heir or the clerk, `isRelativeRole`)
  gets a drip step's relative version where one is written, and the main
  wording where it is not (`stepWordingFor`; owner, 2026-12-10, reversing
  the 2026-12-08 skip rule that sent Relative Text's relatives nothing). The
  disclosure hold still holds any text to a relative that names an amount or
  the source. Any new drip send path must load the person's `role` with the
  enrollment.
- After any `full: true` county pull, check `createdLeadIds` for duplicates.
  Owner name wording drifts between pulls (ET AL, ESTATE OF, DECD) and dedupe
  matches the exact name.
- A notice date a person typed is confirmed and locked (`noticeDateSource`
  'manual'). The notice reader never overwrites it; check `readerMayWriteNotice`
  in `surplus-clock.util.ts` before any new write of `noticeDate`. Sale and
  notice dates belong to the case, so an edit goes to every claimant on it.
- County discovery scripts must call the adapter's real parser, never a quick
  regex written for the sweep.

Opt-outs (every pipeline):

- Every opt-out goes through `OptOutService` (`apps/api/src/opt-out/`): STOP
  texts, replies such as "stop texting me", the email unsubscribe link, the Do
  not call call outcome, and every do not call / Do Not Contact box. Never
  write `Lead.doNotContact` or a detail's `doNotCall` directly; the service
  keeps the two in step and ends the person's drips.
- A claimant's opt-out is the claimant's alone, and a relative's is theirs
  alone. Relatives on a case whose claimant opted out stay reachable.
- A START text undoes only an opt-out that came from a text
  (`optOutSource = 'text'`). One a person, a call or an email link set stays
  until a person clears it.
- Any new send path checks the opt-out of whoever it reaches: the claimant's
  `doNotContact`, or the case person's own `doNotCall`.

Send hours (every pipeline):

- Automated texts, emails and AI calls go out only between 9 AM and 8 PM in
  the recipient's own time (`apps/api/src/send-hours/`). Their zones come from
  the state (Florida: the ZIP) of their address and the area code of the
  number; the time must be allowed in every zone those point to, and with
  nothing known every mainland zone counts.
- Drip sends are checked at the moment of sending (a send outside the hours
  is DEFERRED, not skipped) and planned into the hours. A step's own window
  can narrow the hours, never widen them.
- Anything held overnight longer than a few minutes is written to the
  database and picked up by a cron, never left on a timer (a deploy kills
  timers). Messages a person sends by hand are not limited.

Other pipelines and companies:

- Foreclosures and Tax Sales have no automated outreach. Foreclosure leads are
  created with `autoRespond=false`. Probate has AI messaging off, and drips
  enroll only the `primaryContact` lead, since one heir can own many properties.
- Two companies share one login: Quick Cash Home Buyers and D.I.G. Deeper LLC.
  Surplus leads send as D.I.G. Deeper, everything else as Quick Cash. Every
  send asks `BrandsService` (`apps/api/src/companies/brands.service.ts`):
  `forLead` reads the `brands` row of the company that runs the lead's
  pipeline (`brand_modules`). Never hard-code a company name, phone, website,
  email domain or the AI name "Dax" in anything a seller sees; read the
  brand. Admins edit the brands rows on Settings > Companies (sender name,
  AI name, email setup, packet links). An empty column falls back to the
  old Railway variable or constant (`legacyFor`). Leads have no company column, and
  `checkSameCompany` refuses enrolling a lead in another company's campaign.

## Before opening a PR

Run `pnpm build`, `pnpm test`, and `pnpm lint`. If you touched the schema,
confirm the migration file is committed. Never commit secrets or `.env` files.
If you touched `apps/web`, also run `npx next lint` there (see the traps above).
