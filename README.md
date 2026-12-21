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

## Workers

| | Production | Staging |
| --- | --- | --- |
| Worker | `houzs-tms` | `houzs-tms-staging` (`wrangler --env staging`) |

## Secrets

Names only. Values live in Cloudflare secrets (`wrangler secret put <NAME>`), and locally in `.dev.vars`, which is never committed.

| Name | Used for | Added in |
| --- | --- | --- |
| `SESSION_SIGNING_KEY` | Checking the ERP session pass (D8) | the auth PR |
| `TMS_SERVICE_TOKEN` | Calling the internal ERP endpoints (D12) | the ERP endpoints PR |

The Worker also reads the ERP's KV namespace `SESSION_CACHE` (the sign-out list, D8). It never writes to it.

The SPX login, the SPX webhook secret and the Houzs Connect key are named in the PRs that first use them.
