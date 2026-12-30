# houzs-tms

Houzs transport management backend. Phase 1 is courier delivery for accessories, SPX first.

Decisions: [docs/decisions.md](docs/decisions.md). Working rules: [CLAUDE.md](CLAUDE.md).

## Setup

Needs Node 24 (see `.nvmrc`).

```
npm ci
npm run typecheck
npm test
npm run dev
```

`npm run typecheck` first runs `wrangler types`, which writes `worker-configuration.d.ts` from `wrangler.jsonc`. That file is generated and not committed.

The health check answers at `GET /api/tms/health`.

## Database

Migrations are hand-written SQL in `migrations/`. `npm run test:db` tests them on a throwaway Postgres 17 and needs Docker running.

`npm run migrate` runs the ones that have not run yet on the database in `MIGRATION_DATABASE_URL`. Special characters in the password must be percent-encoded.

`npm run migrate:reverse -- <file name>` reverses the migration that ran last. The name must match it, otherwise nothing changes. The data that migration held is lost.

## Workers

| | Production | Staging |
| --- | --- | --- |
| Worker | `houzs-tms` | `houzs-tms-staging` (`wrangler --env staging`) |
| Booking queue | `houzs-tms-booking` | `houzs-tms-booking-staging` |
| Status queue | `houzs-tms-status` | `houzs-tms-status-staging` |

The queues must exist before the first deploy: `npx wrangler queues create <name>`.

A timer runs every 15 minutes and finishes bookings that stopped half way (D19). It works for the companies in `COMPANIES` in `wrangler.jsonc`. An empty list switches it off. A booking that fails each time is given up after an hour, or after the time the company chose with `PUT /api/tms/settings/company`.

## Deploy to staging

Every merge to the `staging` branch starts the workflow `Deploy (staging)`. A merge to `main` deploys nothing. To deploy again without a merge, start it by hand in GitHub Actions, on `staging`. It first runs all the CI checks, and stops if one fails. Then it runs the new migrations on the staging database, then deploys `houzs-tms-staging`, then checks that it answers, then puts a message in the staging status queue so the TMS does the timer's check right away. It never touches production: it refuses a database that is not the staging one, and it only deploys the staging Worker.

Before the first run:

1. The ERP's TMS branch is on staging. It brings the `delivery_type` column (D20) and the entrypoint that the TMS calls (D12). Another ERP branch on staging takes the entrypoint away again.
2. Both staging queues exist.
3. The GitHub environment `staging`, limited to the `staging` branch, holds the secrets `MIGRATION_DATABASE_URL`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The database address must be the pooler one from Supabase (`postgres.<project>` at `...pooler.supabase.com`): GitHub cannot reach the direct one (`db.<project>.supabase.co`), and the workflow refuses it. The Cloudflare token needs the right "Queues Edit" for the last step.
4. Three secrets have the same value on the staging TMS and on the staging ERP. Set them with `npx wrangler secret put <NAME> --env staging`, once in each repo:
   - `TMS_SERVICE_TOKEN` and `ERP_SERVICE_TOKEN` are new. Make a long random value for each and set it on both.
   - `SESSION_SIGNING_KEY` is the ERP's own. Cloudflare does not show it again, so if nobody kept it, set a new one on both.

The Worker reaches the staging database as `tms_app`, over the Hyperdrive config `houzs-tms-staging`, with query caching off (D13, D22). Its id is under `env.staging` in `wrangler.jsonc` as `HYPERDRIVE`. Production has none yet, so there every endpoint that needs the database answers 503.

## Secrets

Names only. Values live in Cloudflare secrets (`wrangler secret put <NAME>`), and locally in `.dev.vars`, which is never committed.

| Name | Used for | Added in |
| --- | --- | --- |
| `SESSION_SIGNING_KEY` | Checking the ERP session pass (D8), and signing the work the TMS hands to itself (D22) | the auth PR |
| `MIGRATION_DATABASE_URL` | Running migrations (D20, D22). A GitHub secret, not a Cloudflare one | the staging deploy PR |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Deploying the Worker (D22). GitHub secrets, not Cloudflare ones | the staging deploy PR |
| `TMS_SERVICE_TOKEN` | Calling the internal ERP endpoints (D12) | the ERP endpoints PR |
| `ERP_SERVICE_TOKEN` | Letting the ERP ask the TMS for parcel steps and tracking links (D10, D21) | the parcel steps PR |
| `CONNECT_URL`, `CONNECT_KEY` | Sending WhatsApp through Houzs Connect (D18). While either is not set, none is sent. Set them only when Connect meets `docs/connect-contract.md` | the delivery man WhatsApp PR |

`TRACKING_PAGE_URL` is not a secret but a setting in `wrangler.jsonc`: the address of the ERP's tracking page for customers. While it is not set, no tracking link is sent (D21). Set it only when that page is live.

The Worker also reads the ERP's KV namespace `SESSION_CACHE` (the sign-out list, D8). It never writes to it.

The SPX login and the SPX webhook secret are named in the PRs that first use them.
