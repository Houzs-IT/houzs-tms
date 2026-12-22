# Working rules for this repo

This is the Houzs TMS backend. Phase 1 is courier delivery for accessories, SPX first, behind a courier layer so other couriers can plug in later.

## Read first

- `docs/decisions.md`: the agreed design, D1 to D24. It wins over every older document. Never contradict a D-number without asking.
- Requirements, tasks and the roadmap are in the private repo `Houzs-IT/houzs-tms-docs`: `Phase 1/Backend requirements.md` (Chinese), `Phase 1/_tasks/`, `Phase 1/Estimate.md`, `roadmap/tms-roadmap.md`. This repo is public: do not copy them in.

## Who decides

- The owner is the developer of this system. Commercial decisions go to management.
- Any decision not written in `docs/decisions.md` (a name, a table shape, a rule): state it and get the owner's yes before building on it. For a judgement call, give 2 or 3 options with their cost and a recommendation.
- Answer in plain language: business effect first, numbers with their denominator, file paths last.

## Hard rules

- Never merge a PR. Stop at green checks and give the link.
- Ask before installing any software on the owner's PC.
- Production data is read-only.
- Never print, ask for or commit a credential. Secrets live in Cloudflare secrets, never in code or the database.
- No emoji. One requirement = one branch = one PR.
- Commits use the author's GitHub noreply email, never a personal address.
- Never write the word for the company's top person that starts with "b"; write "management".

## Code

- Cloudflare Workers, Hono, TypeScript, Drizzle with hand-written SQL migrations, Supabase Postgres through Hyperdrive. Polling, no WebSockets.
- The TMS writes only the `courier_*` columns on `scm.delivery_orders` and its own `tms` schema. Everything else in the ERP goes through the internal ERP endpoints (D2, D13, D15).
- Every read and write filters by `company_id`.
- Every fix gets a regression test that fails before the fix.
- No timers as fixes, no sleeps. Await the real promise.
- No prose comments. Say it in a name, a type, a test or a lint rule. Kept: `shortcut: <limit>, <when to upgrade>`, `oxlint-disable` with ` -- <reason>`, JSDoc on an export, a ticket or decision id.
- A parameter that decides behaviour is required, never optional with a default.
- Files stay under 2,000 lines.

## Migrations

- Name: `migrations/YYYYMMDDTHHMM_what_it_does.sql`.
- Each carries a `-- REVERSAL:` block, or `-- IRREVERSIBLE - <why>`.
- No demo data. Staging runs before production.

## Release path

Every step goes local, then staging, then a production shadow run, then switch-on behind an off switch.

## Checks

Run before every push; CI runs the same on every PR:

```
npm run typecheck
npm run lint
npm test
npm run test:rules
npm run test:db
npm run check:size
npm run check:migrations
npm run check:contract
```

`npm run test:db` needs Docker running. It starts its own Postgres 17 and removes it afterwards.

A new workflow is not done until it has run green once.
