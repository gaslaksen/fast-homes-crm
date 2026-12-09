# Setting up a customer's copy of Dealcore

Road to January 3.5. Each surplus funds customer runs in its own copy of
Dealcore: its own Railway project (API, Postgres, Redis), its own Vercel web
app, its own Twilio subaccount and Mailgun domain. Their data never shares a
database with yours. Owner decisions (2026-12-09): a copy per customer, county
feeds set by a Railway variable only you can change, your Anthropic key with
monthly caps, and the Railway and Vercel steps done by hand from this list.

Price sheet, for the order form: platform $199 a month with 3 seats; $49 a
month per county feed or $399 for every Florida county covered; extra seat
$59; the first pilot 50% off for 3 months. The customer pays its own IDI,
Twilio and Mailgun. Billing runs from the Stripe dashboard (step 9).

Allow a day of your time, plus 1 to 3 weeks of waiting on their texting
registration (step 3), so start that first.

## 0. What to collect from the customer

- Legal business name exactly as filed with the state, EIN, business address.
- A public website with a privacy policy and an SMS opt-in page (carriers
  check both before approving texting). digdeeperllc.com is the model.
- DNS access for a sending subdomain (for example `mail.theirdomain.com`) and
  for `app.` and `api.` subdomains if they want Dealcore on their own domain.
- The owner's name and email, and how many seats.
- The counties they want. Dealcore can pull Duval, Lee, Polk, Brevard,
  Pinellas, Sarasota, Lake, Alachua, Santa Rosa, Flagler, Citrus, Hernando
  and Charlotte, all in Florida.
- Their IDI account (skip tracing runs through their own IDI batches).

Fill in a copy of `customer.example.json` with all of it. Keep the filled-in
file out of the repository: it holds a password.

## 1. Railway: the API, Postgres and Redis

In the Railway dashboard:

1. New project, named after the customer.
2. Add a Postgres database and a Redis database.
3. Add a service from GitHub repo `gaslaksen/fast-homes-crm`, branch `master`.
4. In that service's settings, match your own API service (the same values
   `.railway/railway.ts` describes):
   - Builder: Dockerfile, path `apps/api/Dockerfile`. Root directory empty.
   - Start command:
     `sh -c 'cd /app/apps/api && npx prisma migrate deploy && node /app/apps/api/dist/main'`
   - Healthcheck path: `/health`.
   - One replica is enough for a pilot.
   - Restart policy: on failure, 10 retries.
5. Variables: paste `env.template` and fill it in. Leave the three
   `<printed by setup.ts>` lines for step 6.
6. Networking: generate a Railway domain, or add `api.theirdomain.com` and
   point their DNS at it.
7. Deploy. The first deploy runs every migration on the empty database.
   The API refuses to start without Twilio credentials, so do step 3's
   subaccount first. If it is not ready yet, set
   `ALLOW_SIMULATED_SMS="true"` for the first boot (nothing texts anyone)
   and remove it once the Twilio variables are in.

Do not run `railway config apply` against any project from this repository's
`.railway/railway.ts`: it describes your own project and service.

## 2. Vercel: the web app

1. New project from the same GitHub repo, framework Next.js, root directory
   `apps/web`.
2. Environment variable `NEXT_PUBLIC_API_URL` = their API address from step 1.
3. Deploy, then add `app.theirdomain.com` if they want their own domain, and
   set the API's `FRONTEND_URL` to the final web address.

## 3. Twilio: their subaccount and texting registration (start this first)

1. In your Twilio console, create a subaccount named for the customer. Put its
   SID and auth token in the API variables.
2. Under the subaccount, register their A2P 10DLC brand (their EIN and legal
   name) and a campaign for surplus funds outreach. Use their website's
   privacy policy and opt-in page. Surplus wording can draw extra vetting.
3. Buy their number(s) in the subaccount and add them to the campaign once it
   is approved. Point each number's webhooks at their API, the same paths as
   your numbers:
   - Messaging, a message comes in: `https://<their API>/webhooks/twilio/inbound`
   - Messaging status callback: `https://<their API>/webhooks/twilio/status`
   - Voice, a call comes in: `https://<their API>/calls/twilio/incoming`
   - The TwiML app's voice URL (browser dialer): `https://<their API>/calls/twilio/voice`
4. Create an API key and a TwiML app in the subaccount for the browser dialer
   (`TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID`).
5. Keep `SMS_TEST_MODE="true"` until the campaign is approved.

## 4. Mailgun: their sending domain

1. Add `mail.theirdomain.com` in Mailgun and give the customer the DNS records
   (SPF, DKIM, MX for replies). Wait for it to verify.
2. Add an inbound route for that domain forwarding to
   `https://<their API>/webhooks/mailgun/inbound` (same as yours).
3. Set `MAILGUN_DOMAIN`, the From address and the signing key in the API
   variables. The domain and From can also be set on Settings > Companies.

## 5. Mail

There is no mail house: Lob was dropped and letters are printed from the
board's print run and mailed by hand. Tell the customer.

## 6. Create their account

From `apps/api` on your machine, against their database (copy the public
Postgres URL from their Railway project):

```bash
DATABASE_URL="<their Postgres URL>" npx ts-node scripts/customer-setup/setup.ts customer.json --dry-run
DATABASE_URL="<their Postgres URL>" npx ts-node scripts/customer-setup/setup.ts customer.json
```

The dry run checks the file and that the database is empty. The script
refuses any database that already has an account, a user or a lead, which
keeps it off your own. It creates their account, the owner's login, their
company (Settings > Companies), the pipelines it runs, their phone numbers
(assigned to their company, which their texting needs) and the compliance
footer, then prints three variables. Put those in their Railway API service:

- `SURPLUS_DEFAULT_ORG_ID`
- `FORECLOSURE_DEFAULT_ORG_ID`
- `SURPLUS_FEED_COUNTIES`

and redeploy.

## 7. Check it

```bash
API_URL="https://<their API>" OWNER_EMAIL="<owner email>" OWNER_PASSWORD="<temp password>" \
  EXPECTED_COUNTIES="Lee, Polk" npx ts-node scripts/customer-setup/check.ts
```

It confirms the API answers, the owner can sign in, the company is theirs and
not yours, the copy pulls exactly the paid counties, and the Daily Brief is
off. It writes nothing.

## 8. Hand over

- The owner signs in at their web address and changes the password at once
  (Team, Change Password), then invites their team from Team.
- The first county pull runs the next Monday at 4:30 AM Eastern. To fill the
  board sooner, use the board's refresh for each county.
- Walk them through Settings > Companies (texting sender name, AI name,
  packet links) and their IDI batch.

## 9. Billing in the Stripe dashboard

Owner's decision (2026-12-09): pilots are billed from the Stripe dashboard,
with no billing code in Dealcore yet. Stripe was picked as the cheapest for
monthly US business bills: about 1.5% paid by bank transfer (ACH, 0.8% capped
at $5, plus 0.7% for Stripe Billing), against 5% + 50 cents at Paddle or
Lemon Squeezy, whose sales tax handling Florida SaaS does not need. Build the
code (Stripe updating seats and counties itself, an account going read-only
when a payment lapses) at about five customers or with self-serve signup.

### Once, in your Stripe account

1. Business details, bank account for payouts, and statement descriptor
   (`DEALCORE`) under Settings.
2. Settings > Payment methods: turn on **ACH Direct Debit** (cheapest for a
   monthly business bill) and cards.
3. Product catalog: create one product, **Dealcore**, with four monthly
   prices in USD:

   | Price name | Amount | How it is used |
   |---|---|---|
   | Platform, 3 seats | $199 a month | One per customer |
   | County feed | $49 a month, per unit | Quantity = counties they pay for |
   | All Florida counties | $399 a month | Instead of county feeds; cheaper from 9 counties up (9 x $49 = $441) |
   | Extra seat | $59 a month, per unit | Quantity = seats beyond 3 |

4. Coupons: create **PILOT50**, 50% off, duration *repeating* for 3 months.
   It applies to the whole subscription and drops off by itself.
5. Settings > Billing > Customer portal: turn it on so customers can update
   their payment method and download invoices. Turn **off** their ability to
   change plans or quantities: counties and seats change only through you,
   because the county list in Railway has to change with them.
6. Settings > Billing > Subscriptions and emails: turn on Smart Retries and
   the emails for failed payments and expiring cards.
7. Stripe Tax: leave off. The sources checked say Florida does not tax SaaS;
   have your accountant confirm, especially for the county data feeds, and
   before selling outside Florida.

### For each new customer

1. Customers > Add customer: their legal business name, billing email and
   address.
2. On the customer, Create subscription:
   - Platform, 3 seats, quantity 1.
   - Either County feed with quantity = the number of counties in their
     `SURPLUS_FEED_COUNTIES`, or All Florida counties, quantity 1.
   - Extra seat, quantity = seats beyond 3 (leave off if none).
   - Coupon PILOT50 for the first pilot.
   - Payment: **Email invoice to the customer** with payment due in 7 days
     (they pay by ACH or card from Stripe's hosted page), or *Automatically
     charge* once they have saved a bank account. Start date: the day their
     copy is handed over.
3. In the subscription's metadata, add `county_feeds` with the same list as
   their `SURPLUS_FEED_COUNTIES`, so the two can be compared at a glance.
4. Send them the customer portal link (Settings > Billing > Customer portal >
   copy link) for payment details and invoices.

### When something changes

- **A county added or dropped:** change the County feed quantity on their
  Stripe subscription (Stripe prorates it), update the `county_feeds`
  metadata, then edit `SURPLUS_FEED_COUNTIES` on their Railway API service
  and redeploy. Always both, the same day.
- **Seats:** change the Extra seat quantity, then raise their seat limit. Their
  copy has one account, so in their Postgres (Railway's Data tab, or `psql`
  with their database URL):
  `UPDATE "organizations" SET "maxUsers" = <seats>;`
- **A failed payment:** Stripe retries and emails them. If it is still unpaid
  after the retries, talk to them first; to stop their service, set
  `SURPLUS_FEED_COUNTIES="none"` (pulls stop, their data stays) rather than
  deleting anything.
- **Cancelling:** cancel the subscription at period end, set
  `SURPLUS_FEED_COUNTIES="none"`, and agree how long their copy stays up for
  them to export their data before you shut the Railway project down.

## Later changes

- **A county added or dropped:** change their Stripe subscription first (step
  9), then edit `SURPLUS_FEED_COUNTIES` on their API service and redeploy. The
  board's feed strip follows it.
- **More seats:** raise the Extra seat quantity in Stripe and the account's
  seat limit (`organizations.maxUsers`), as in step 9.
- **AI costs:** the notice reader and obituary search are capped by the
  monthly budgets in their variables. AI texting has no cap of its own yet;
  watch it in the Anthropic console.
- **Code updates:** their Railway service deploys from `master` like yours, so
  every merge reaches every customer copy. Check each copy's deploy after a
  merge with a migration.
