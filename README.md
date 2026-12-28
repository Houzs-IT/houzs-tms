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

The queues must exist before the first deploy: `npx wrangler queues create <name>`.

A timer runs every 15 minutes and finishes bookings that stopped half way (D19). It works for the companies in `COMPANIES` in `wrangler.jsonc`. An empty list switches it off. A booking that fails each time is given up after an hour, or after the time the company chose with `PUT /api/tms/settings/company`.

## Secrets

Names only. Values live in Cloudflare secrets (`wrangler secret put <NAME>`), and locally in `.dev.vars`, which is never committed.

| Name | Used for | Added in |
| --- | --- | --- |
| `SESSION_SIGNING_KEY` | Checking the ERP session pass (D8) | the auth PR |
| `MIGRATION_DATABASE_URL` | Running migrations (D20, D22). A GitHub secret, not a Cloudflare one | the staging deploy PR |
| `TMS_SERVICE_TOKEN` | Calling the internal ERP endpoints (D12) | the ERP endpoints PR |
| `CONNECT_URL`, `CONNECT_KEY` | Sending WhatsApp through Houzs Connect (D18). While either is not set, none is sent. Set them only when Connect meets `docs/connect-contract.md` | the delivery man WhatsApp PR |

`TRACKING_PAGE_URL` is not a secret but a setting in `wrangler.jsonc`: the address of the ERP's tracking page for customers. While it is not set, no tracking link is sent (D21). Set it only when that page is live.

The Worker also reads the ERP's KV namespace `SESSION_CACHE` (the sign-out list, D8). It never writes to it.

The SPX login and the SPX webhook secret are named in the PRs that first use them.
