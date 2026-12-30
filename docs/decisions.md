# Houzs TMS - decision record

Decisions agreed with the owner on 2026-12-21, before the repo was built. Each one says what was decided, why, and which older document it changes. Older documents are not rewritten; they carry a pointer to the decision here.

Sources read: the TMS kickoff prompt, `tms-plan/tms-roadmap.md` (draft v3), `houzs/TMS/Phase 1/Backend requirements.md` (sections 1-22), tasks spx-01 to spx-22, the artifact "SPX parcel flow - Phase 1", and the ERP code on `Houzs-Century/Houzs-ERP` main.

Words: SO = sales order. DO = delivery order. Postage DO = a DO with delivery type POSTAGE. One parcel = one postage DO = one courier order = one tracking number.

## Data

### D1. Courier data lives on the ERP's delivery orders, in the shared database

- The TMS and the ERP use the same Supabase Postgres database.
- Courier data is stored as new columns on `scm.delivery_orders`. There is no separate shipment or parcel table: a postage DO is the parcel.
- Why: one record per parcel, no copy to keep in step, and the ERP screens already show DOs.
- Changes: roadmap decision 16 (TMS-owned shipment and parcel tables).

### D2. One owner per column: the TMS owns `courier_*`

- The TMS owns, migrates and writes only columns named `courier_*` on `scm.delivery_orders`.
- The ERP owns every other column, including `status`, the timestamps, POD, money, items, customer, address, the existing lorry and sea-freight columns, and the new `delivery_type`.
- CI in the TMS refuses any write or migration on `scm` outside `courier_*`. CI in the ERP refuses any write or migration on `courier_*`.
- One exception (owner, 2026-12-22): the TMS also adds two row security policies to `scm.delivery_orders`, both for `tms_app` only (D13). Everything the TMS adds there, checks and indexes included, has a name starting with `courier_`.
- At pickup (2001) and delivery (4001) the TMS updates `courier_status`, then calls the ERP to move `status`.

### D3. Postage DO lifecycle

- The ERP creates the postage DO as DRAFT before the courier order is made. A draft is only a draft: no stock moves, it uses up no SO quantity, and it has no tracking number.
- When the courier accepts the order, the DO becomes Confirmed (`LOADED`) and the ERP deducts stock from the sending warehouse, which also clears the SO line's batch claim. This is the rule lorry DOs follow, and it stops the same goods from being sent twice (owner, 2026-12-23). Replaces: DRAFT until pickup, stock deducted at pickup.
- Pickup (SPX 2001): Confirmed to IN_TRANSIT, no stock movement. The ERP emails the customer now, not at Confirmed (owner, 2026-12-23).
- Delivered (SPX 4001): the ERP moves IN_TRANSIT to DELIVERED. The SO becomes Delivered once all its postage DOs are delivered.
- Cancel before pickup: Confirmed to CANCELLED, and the stock is put back.
- Changes: requirements sections 9, 10 and 11, and artifact steps 5.2 and 7.

### D4. Columns and tables

ERP-owned, added by an ERP migration:

- `scm.delivery_type` enum `LORRY`, `POSTAGE`, and column `delivery_type` on `scm.delivery_orders`, set at Convert to postage.

TMS-owned columns on `scm.delivery_orders`:

| Column | Holds |
| --- | --- |
| `courier_code` | which courier (enum) |
| `courier_order_ref` | our order ref, max 31 characters, reused on retry |
| `courier_tracking_no` | unique per courier |
| `courier_tracking_url` | the courier's own public page of the parcel, as the courier gives it. Only an https address is kept |
| `courier_status`, `courier_status_code`, `courier_status_at` | our status, the courier's raw code, when |
| `courier_booked_at` | when the courier order was created |
| `courier_pickup_slot_start`, `courier_pickup_slot_end` | chosen pickup slot |
| `courier_return_warehouse_id` | where returns go |
| `courier_weight_g`, `courier_length_mm`, `courier_width_mm`, `courier_height_mm` | parcel weight and size |
| `courier_billed_weight_g` | the weight the courier charges for |
| `courier_declared_value_sen`, `courier_fee_estimate_sen`, `courier_fee_actual_sen` | money in sen |
| `courier_packed_at`, `courier_packed_by` | AWB scan |
| `courier_last_error_kind`, `courier_last_error_msg` | last failure |
| `courier_cancelled_at`, `courier_cancelled_by`, `courier_cancel_reason` | when, who and why cancelled |

Schema `tms`. Every table has `id`, `company_id` and `created_at`, and points at the DO by `delivery_order_id` with no foreign key into `scm`.

| Table | Holds |
| --- | --- |
| `tms.courier_status_events` | every status received: courier, tracking number, raw code, our status, occurred and received times, source, raw payload, processed time (the ERP has it), notified time (its alerts and messages are sent). Unique on courier, tracking number, raw code and occurred time. |
| `tms.courier_pushes` | each message of the courier's webhook, from the moment it is answered: DO number, tracking number, raw code, our status, times, expected days, raw payload, processed time (D24) |
| `tms.courier_create_attempts` | every create attempt: order ref, who, when, outcome, error, the request sent (D16), the courier's reply, when it answered, when IT was told |
| `tms.booking_jobs` | one row per press of the booking button: who, what was asked, the result of each DO, when it finished (D24). No customer data |
| `tms.parcel_turns` | who is working on a DO now, and until when (D24). Deleted when done |
| `tms.courier_scan_log` | every AWB scan: who, when, warehouse, WhatsApp number, message id, result, when it was sent and when it may be tried next |
| `tms.courier_settings` | per company and warehouse: sender name, phone, address and postcode, city and state if known, delivery man name and phone |
| `tms.pickup_reminders` | one row per DO whose bell rang because the courier did not collect the packed parcel in time (D19) |
| `tms.courier_outages` | one row per courier that gives no answer, and since when. Deleted when it answers (D19) |
| `tms.manual_pickups` | who marked a parcel as picked up while the courier gave no answer, when and why (D19) |
| `tms.tracking_links` | one code per SO for the public tracking page (D21) |
| `tms.tracking_link_sends` | one row per SO of a collected parcel, with the tracking link WhatsApp to the customer: number, message id, result, when it was sent and when it may be tried next (D18) |
| `tms.settings` | one row per company: status check interval and last check (D19), how long a booking that fails is tried again (D19), how long snapshots are kept (D16) |
| `tms.fake_courier_orders` | the fake courier's orders (D24) |
| `tms.fake_courier_outages` | one row per company whose fake courier gives no answer, and until when (D24) |

- Added by the owner on 2026-12-22, with the migrations: billed weight, who cancelled and when, the sender's postcode, `tms.settings` and `tms.tracking_link_sends`.
- Added by the owner on 2026-12-23, with background booking: `tms.booking_jobs`, and `answered_at` on the attempts. On 2026-12-24: `tms.parcel_turns`, and `notified_at` on the statuses. On 2026-12-28: `tms.courier_pushes`, and `courier_eta_from` and `courier_eta_to` on the DO, the days between which the courier expects to deliver. On 2026-12-30: `tms.pickup_reminders`, `tms.courier_outages`, `tms.manual_pickups` and `tms.fake_courier_outages`, and `courier_tracking_url` on the DO.
- An order ref is unique within a company, and an SO has at most one working tracking link.

- Changes: requirements section 14 and task spx-01. The draft names `parcel_weight_g` and `parcel_dims_mm` become `courier_weight_g` and three `_mm` columns. The draft enum `INTERNAL` becomes `LORRY`.
- Not covered here and still ERP-side in spx-01: product weight and size, last typed weight and size per item, SO address status and the customer's raw reply.

### D5. Our own courier status

`courier_status` is our status. Courier codes are mapped inside the courier adapter, and nothing outside it knows SPX codes.

| SPX code | Our status | Effect |
| --- | --- | --- |
| create success, 1001 | BOOKED | ERP confirmed call (D3) |
| our AWB scan | PACKED | WhatsApp to the delivery man |
| 2001 | IN_TRANSIT | ERP picked-up call, tracking link to the customer |
| 2006 | DELIVERING | |
| 4001 | DELIVERED | ERP delivered call |
| 3001, 5001, 5002, 5003, 6001, 6002, 6003 | PROBLEM | red, one bell alert per DO per code |
| 7001 | CANCELLED | ERP cancel call |
| unknown | unchanged | stored, IT alerted once |

Status only moves forward. PROBLEM and CANCELLED can arrive at any time.

- The same status twice is kept twice, so staff see every step (owner, 2026-12-28). The bell still rings once for each DO and code, and the ERP is still told once.
  - The status of the DO says what the ERP knows already. A step that tells it nothing new, such as a hub scan after the pickup, never calls the ERP.
  - A bell that did not ring is tried again by the timer. A problem whose bell has not rung when the parcel is delivered or cancelled rings no more.
  - IT hears once for each company about a code nobody knows, whichever DO brings it. That bell does not count for staff: once the code means a problem, they get their own.
    - Once IT has added the code, the next status check gives the steps that have it their meaning. The ERP and staff then hear what they could not hear before.
  - The timer rings in a new order in every run, so a bell that the ERP always refuses never keeps the others waiting for good.
- The DO shows the days between which the courier expects to deliver, as Malaysian days. A message about an older status never replaces them, and neither does a courier that does not say.

- An older status, by the courier's time, is kept as a record and never replaces a newer one on the DO (owner, 2026-12-24).
  - A cancel always counts, whatever its time (owner, 2026-12-24).
  - PACKED is ours. The scan never changes the courier's code or time on the DO, so a later courier status replaces PACKED just as it replaces BOOKED, also a pickup from before a late scan. When the courier says BOOKED again, a parcel that was scanned stays PACKED. Staff see the time of the scan as the time of PACKED (owner, 2026-12-28).
  - When the courier does not say when, the status time on the DO stays empty. The TMS never fills in its own time, so a later status is never held back (owner, 2026-12-24). Such a status replaces only BOOKED, or another one without a time, and is not kept as a record, because a record needs a time. When the ERP must hear it, the DO shows that the ERP is behind until the ERP has it.
- Whether the courier has collected a parcel is read from all its statuses, because the last code can be one we do not know (owner, 2026-12-24).
- "The ERP has it" and "its alerts and messages are sent" are recorded apart. The ERP step closes only the statuses it was told of; one that arrives meanwhile stays open (owner, 2026-12-24).

The parcel list is `GET /api/tms/parcels` (owner, 2026-12-23):

- `contracts/tms.openapi.json` holds the path, the filters and the answer's fields. The ERP frontend builds against it.
- Parcels are grouped by SO, 50 SOs a page, highest SO number first. That stands in for "newest first", because `tms_app` cannot read the date a DO was created (D13).
- A parcel with goods of several SOs is listed once, in the group of the SO on its DO, and names all its SOs in `soNumbers` (D15). The parcel count, the SO count and the pages do not change.
- The whole number of any of its SOs finds such a parcel. Part of a number finds only the SO on the DO. `src/erp/so-number.ts` holds the shapes of an SO number; other text is not sent to the ERP.
- The list opens without the ERP. It waits 3 seconds for each ERP call and does not try again. Without an answer it shows the SO on the DO and searches as before, and `soNumbersComplete` is false.

When the ERP's DO status is CANCELLED (owner, 2026-12-23):

| `courier_status` | Shown as | Red | Found by |
| --- | --- | --- | --- |
| empty | Cancelled | no | CANCELLED, not NOT_BOOKED |
| CANCELLED | Cancelled | no | CANCELLED |
| anything else | the courier status | yes, because the courier may still come | the courier status |

- An old error does not make a cancelled DO red. A cancelled DO stays in the list and is not counted among the SO's parcels.
- The list can also be filtered by one problem: PICKUP_FAILED, ON_HOLD, DAMAGED, LOST, RETURNING, RETURN_FAILED, RETURNED. PROBLEM still finds them all, also a code nobody knows. These are words for the filter, not values of the database enum. Each adapter's status table says which of its codes mean which problem, so the filter always agrees with the words staff see (owner, 2026-12-23).

### D6. Uppercase enums

- Every fixed-value column is an uppercase Postgres enum in `tms`. Input is uppercased at the API edge and an unknown value gets a 400. Adding a value is an IRREVERSIBLE migration.
- `tms.courier_code` FAKE, SPX
- `tms.courier_status` BOOKED, PACKED, IN_TRANSIT, DELIVERING, DELIVERED, PROBLEM, CANCELLED
- `tms.courier_error_kind` DATA, SYSTEM
- `tms.courier_event_source` WEBHOOK, HOURLY_CHECK, MANUAL, FAKE
- `tms.courier_attempt_outcome` OK, DATA_ERROR, SYSTEM_ERROR, NOT_SURE (D24)
- `tms.whatsapp_send_status` SENT, FAILED
- `courier_status_code` stays text, because courier codes are not ours.

## Auth and access

### D7. Which endpoints need a signed-in user

- Signed-in user: list postage DOs, pickup slots, fee estimate, create orders, cancel, batch AWB, AWB scan, mark picked up (later), settings, and the fake courier tester (only where SPX is simulated, never in production).
- Courier signature: the webhook.
- No caller: the cron jobs and the queues. They hand their work to `/api/tms/background`, which takes only what the TMS itself signed less than a minute ago (D22).
- Random code: the public tracking page. The ERP serves it and asks the TMS behind it, so the TMS has no public endpoint for it (owner, 2026-12-28, D21).
- Convert to postage (spx-22) is an ERP endpoint.

### D8. The TMS checks the pass locally, with no ERP call

- The TMS verifies `X-Session-Pass` with the shared `SESSION_SIGNING_KEY` (Cloudflare secret). There is no ERP verify endpoint.
- The ERP owns sign-in. The TMS only checks whether this person may use this courier endpoint. It never signs anyone out and never changes sign-in data. The ERP frontend must not clear the login because of a TMS answer; only the ERP's own answer may do that (owner, 2026-12-22).
- When a new pass can fix it (missing, expired, wrongly signed, from another login, or signed out), the TMS answers 401 `session_expired`. The ERP frontend makes one ordinary ERP call to pick up a renewed pass, then retries once. That is a frontend-only change.
- When a new pass cannot fix it (older than the version in D9, or unreadable), the TMS answers 503 `pass_not_supported` with "Courier is not available yet, please contact IT." Signing in again would give the same pass (owner, 2026-12-22).
- Crew PIN sign-ins (`origin` `field`) and sign-ins that must change their password (`origin` `password_change`) are refused with 403 on every TMS endpoint, before the company and permission checks, for `*` users and the AWB scan too. The codes are the ERP's own: `field_session_scope` and `password_change_required` (owner, 2026-12-22).
- AI connector sign-ins (`origin` `pos_ai`) are refused in the same way, with the ERP's own code `pos_ai_session_scope`. The ERP lets them open a short list of POS paths only, and its forward to the TMS runs before that check (owner, 2026-12-28).
- Only the sign-ins the TMS knows may go on to the company and permission checks: an ordinary sign-in (`origin` `null`) and a POS PIN sign-in (`origin` `pos`). Any other `origin` is refused with 403 `sign_in_not_supported`, so a new kind of ERP sign-in is refused until it is added here (owner, 2026-12-29).
- The pass belongs to one login: the frontend sends the login token (`Authorization: Bearer`) with it, and the TMS checks the pass's `sid` against that token, as the ERP does.
- Sign-outs and role changes reach the TMS at once: the TMS reads the ERP's revocation list in KV `SESSION_CACHE` and refuses a pass issued before a revocation. If KV fails, the request goes through, as in the ERP (owner, 2026-12-21). Cloudflare KV has no read-only binding, so the type enforces it: TMS code gets the list through `AuthBindings`, which can only `get`, and typecheck fails on a write (owner, 2026-12-22).

### D9. Companies go in the pass

- The ERP adds a `companies` claim and a `scm_config_writer` claim to the pass, moving the claims version from 5 to 6. `scm_config_writer` is the answer the ERP already gives its own frontend, so the TMS does not copy the ERP's settings rule (owner, 2026-12-21).
- The TMS accepts version 6 or newer, so later ERP version bumps do not lock users out (owner, 2026-12-21).
- `companies` is a list of `{ id, code }`: the active companies the person may act in, for example `[{ "id": 1, "code": "HOUZS" }]` (owner, 2026-12-22).
- The TMS picks the company from the pass, with no ERP call (owner, 2026-12-22):
  - `X-Company-Id` may hold a company ID or a company code, in upper or lower case. A company the person does not belong to, or an unknown one, gets 403 `not_your_company`. The TMS does not fall back to another company as the ERP does.
  - With no header: the person's only company. With several, the ERP site's default if they belong to it: 2990 on a 2990 site, otherwise HOUZS. If they do not, 400 `pick_a_company`.
  - The ERP site comes from `X-Forwarded-Host`, which the ERP's `/api` proxy sets. A faked value can only choose among the person's own companies.
- The ERP calls `bustUserSessions` when a person's company access changes, in both `PUT /users/:id/companies` and `PATCH /users/:id`, after the change is saved. Without it, a removed company keeps working until the pass expires, up to 8 hours (owner, 2026-12-22).

### D10. Courier access is its own tick, not DO access

Two position capabilities decide, beside `scm.do.load` in the ERP's Roles & Permissions (owner, 2026-12-22):

- `scm.do.courier_view` (Courier view): list parcels, print or reprint AWBs.
- `scm.do.courier_manage` (Courier manage): everything in Courier view, plus pickup slots, fee estimate, create, cancel, mark picked up, AWB scan and reading the settings. It works without Courier view being ticked.

The TMS checks in this order, from the pass only:

1. `*` passes.
2. Sales staff are refused, even if ticked, using the ERP's Sales test: position group, department name, position name. The ERP limits them to their own SOs' DOs, which the TMS cannot work out from the pass; they see tracking in the ERP, on the SO page, in the "Delivery tracking" block that already shows their lorry deliveries (owner, 2026-12-28).
   - They see the status, each step with its time, the expected delivery days and the tracking number. There is no map for a courier.
   - The ERP's server asks the TMS for the steps, with a key of its own, `ERP_SERVICE_TOKEN`. The ERP checks whose SO it is (owner, 2026-12-28).
   - The address is `/internal/erp/parcel-steps`, for up to 20 DOs at once. Only the TMS's `ErpInternalEntrypoint` serves it, which the ERP reaches through a service binding, so it is not on the public address. The answer holds nothing about the customer (owner, 2026-12-28). `contracts/tms-internal.openapi.json` holds the fields.
   - It gives the address of the courier's own page of each parcel, for the ERP's button (owner, 2026-12-30). The courier sends it with the order and with each status, so the TMS never builds one. It is empty until the courier gives one, and always empty for the fake courier.
3. Staff need SCM access: `scm.access`, or any SCM page granted.
4. The capability in the table.

| Endpoint | Needs |
| --- | --- |
| list, print or reprint AWB | Courier view or Courier manage |
| pickup slots, fee estimate, create, cancel, mark picked up | Courier manage |
| AWB scan | `scm.do.load` or Courier manage |
| read settings | Courier manage, or `scm_config_writer` in the pass (D9) |
| change settings | `scm_config_writer` in the pass (D9) |
| fake courier tester | Courier manage, only where SPX is simulated, never in production |

- DO view, DO edit, `scm.so.view_all` and the "no SCM page matrix" pass (HC-0305) do not decide courier access. Positions with full page access, such as HR Manager, would otherwise see every parcel's customer details.
- Reading the settings is limited because they hold the delivery man's phone number.
- The warehouse settings (owner, 2026-12-23) are `GET /api/tms/settings/warehouses` and `PUT /api/tms/settings/warehouses/{warehouseId}`. `contracts/tms.openapi.json` holds their fields.
  - The sender's name, phone, address and postcode are all required. The delivery man may be left empty; then a scan sends no WhatsApp.
  - A save checks the details with the same rules as a courier order, so a mistake shows at once.
  - The list shows every active warehouse, and an inactive one only if it has settings.
  - Only the company's own warehouses can be saved. The TMS asks the ERP first (D15, endpoint 3) and saves nothing when the ERP does not answer.
  - When two people save, the last one wins.
  - City and state are not asked for until SPX says it needs them (see Open).
- What a company sets for itself is `GET` and `PUT /api/tms/settings/company`, with the same rights (owner, 2026-12-24). The ERP shows it on its System Configuration page. It starts with `bookingRetryMinutes` (D19); the status check interval joins it with the status check.
- The two capabilities are new. The ERP adds them and the default ticks, and goes live before the TMS.

### D11. Auth code lives in one shared package, `@houzs-it/auth`

- The token check, the sign-out list, the pass check and the SCM access rules live in the public repo `Houzs-IT/auth`, package `@houzs-it/auth`. The ERP and the TMS both install the package file attached to its GitHub Release. No token is needed. `dist/` is not kept in Git; the tag builds it (owner, 2026-12-22). (Owner, 2026-12-21: one copy, so the two systems cannot drift apart.)
- Each system keeps its own rules on top. The TMS keeps the pass fields it reads, the minimum pass version (D9) and the courier access rule (D10).
- A change is a PR in `Houzs-IT/auth` with a version bump, a tag on `main` after merge, which builds the release, then a version bump PR in the ERP and in the TMS.
- Until the ERP switches to the package (its own PR), the ERP keeps its own copy. The package uses the same token format and sign-out keys as that copy.
- Replaces: copying the code into the TMS and a shared test-case file fetched from the ERP. Changes roadmap decision 7: the Auth repo is built now, ahead of the courier endpoints.

### D12. The TMS calls the ERP with its own key over a service binding

- A new `TMS_SERVICE_TOKEN` Cloudflare secret in both Workers. The ERP maps it to a TMS-only identity that can reach only `/internal/tms/*`.
- A Cloudflare service binding carries the calls, so these endpoints are not reachable from outside.
- In the TMS the binding is named `HOUZS_ERP`, so it is not mixed up with another ERP (owner, 2026-12-23), and points at the ERP's `TmsInternalEntrypoint`. On production, it and `TMS_SERVICE_TOKEN` are added once the ERP side is on its `main`. Staging has them earlier, so the whole flow can be tried before anything goes live (owner, 2026-12-28). The ERP's TMS branch must be on staging before the TMS and stay there: a staging deploy of another ERP branch takes the entrypoint away, and the TMS's calls to the ERP then fail. Until they are there, the endpoints that need the ERP answer 503 "Courier is not available yet, please contact IT."
- The ERP records "done by TMS" plus the user who acted, passed along by the TMS.

## Boundaries with the ERP

### D13. ERP data comes through ERP endpoints; the TMS database login is narrow

- Everything the TMS reads or changes in the ERP goes through internal ERP endpoints, except the DO columns below.
- Phase 1 database login `tms_app`, enforced by Postgres grants:

| On | Read | Write |
| --- | --- | --- |
| `scm.delivery_orders`: `id`, `company_id`, DO number, `delivery_type`, `status`, sending warehouse, SO id, customer name, address, phone, all `courier_*` | yes | `courier_*` only |
| other `scm.delivery_orders` columns | no | no |
| other `scm` tables | no | no |
| `tms` schema, except the migration history | yes | yes |

- `tms_app` sees and changes postage DOs only (owner, 2026-12-22). The ERP has row level security on for every `scm` table, so without a policy the login sees no rows at all. The policies let in `delivery_type = 'POSTAGE'` and nothing else, so a TMS fault cannot touch a lorry DO.
- The database also limits `tms_app` to one company at a time (owner, 2026-12-23). Each transaction sets `tms.company_id`, and the policies on `scm.delivery_orders` and on every `tms` table except the migration history let in only that company's rows, for reading and writing. With no company set, reads find no rows and an insert is refused.
  - The setting lasts for one transaction, because Hyperdrive gives the same connection to other requests.
  - `inCompany` in `src/db/client.ts` is the only way to the database, and it needs a company. Queries still filter by `company_id` themselves.
  - A new `tms` table needs the same policy; a database test fails without it.
- These limits cover tables, not functions in `scm`. That stays as it is (owner, 2026-12-30): the TMS and the ERP share one database, and the TMS calls none of those functions.
- The migration creates `tms_app` without a password. The owner sets it, so it never enters the code.

### D14. The TMS will own all DOs, in stages

- The TMS will become the single owner of all DOs, postage and lorry.
- Phase 1 is courier only. Lorry DOs move later as their own requirement, with their routes and screens.
- Stock always stays in the ERP. The TMS calls the ERP to deduct.
- There is never a time with two writers for the same column.

### D15. Nine internal ERP endpoints for Phase 1

All under `/internal/tms/*`, reachable only through the service binding with the TMS key. Every change endpoint is safe to repeat.

| # | Endpoint | Kind | The ERP |
| --- | --- | --- | --- |
| 1 | postage DO lines | read | item code, name, quantity, unit price, every SO of the DO, whether it can ship |
| 2 | an SO's postage DOs | read | customer name and the SO's postage DOs, for the tracking page |
| 3 | warehouses | read | the company's warehouses, for settings |
| 4 | create draft postage DOs | change | one DRAFT DO per parcel, no stock movement; refuses goods that may not be posted |
| 5 | postage picked up | change | Confirmed to IN_TRANSIT, dispatch time, customer email |
| 6 | postage delivered | change | IN_TRANSIT to DELIVERED, POD time, SO Delivered when all are done. From an earlier status it does the missed steps first |
| 7 | cancel postage DO | change | DRAFT or Confirmed to CANCELLED, stock put back |
| 8 | bell alert | change | PROBLEM, fee over 20%, unknown code, create failure |
| 9 | postage DOs confirmed | change | DRAFT to Confirmed, deduct stock (owner, 2026-12-23) |

- Request and response shapes: `docs/erp-contract.md`.
- One postage DO can carry goods of several SOs of one customer (owner, 2026-12-23):
  - A DO belongs to every SO that one of its lines comes from. The SO on the DO's header (`so_doc_no`) counts only when no line comes from an SO, or the DO has no lines.
  - The ERP works this out, because the TMS cannot read DO lines (D13). Endpoint 1 gives a DO's SOs in `soNumbers`; endpoint 2 gives an SO's DOs by the same rule.
  - When the addresses of those SOs are written differently, staff decide whether it is one place (owner, 2026-12-29). The ERP refuses the parcel and lists the addresses, the screen shows them, and staff pick the SO whose name, phone and address the parcel uses. When it is not one place, staff make two parcels. The TMS never compares addresses and never picks one by itself, and it does not log them.
- When the ERP refuses a TMS call that only IT can fix, the ERP rings IT's bell itself (owner, 2026-12-30). The TMS cannot ask for that bell: it would use the same key.
  - Only two answers count: 401, the key is wrong or missing, and 400, the request has the wrong form. A rule of the ERP (404, 409) is for staff to read, and the TMS tries again when the ERP is busy, broken or silent. None of those ring IT.
  - The same error rings once a day until it is fixed. A wrong key is one error for all calls. A wrong form is one error for each endpoint.
  - When it works again, no bell says so.
  - The ERP cannot see a TMS that has no key at all or cannot reach it. So the first production deploy checks that one call to the ERP works.
- Changes: requirements section 15. Most of its rows become TMS endpoints. The ERP keeps Convert to postage, the Postage Planning lists, release of held stock, and the Connect callback.

### D16. Snapshot of what was sent to the courier

- `tms.courier_create_attempts.request` (jsonb) holds the exact order sent: items, quantities, declared value, addresses. It is never synced or edited.
- Successful attempts: after 12 months the name, phone and address are blanked and the rest kept. Failed attempts: the whole snapshot is deleted after 90 days. Both periods are settings.
- Why: disputes need a record of what the courier was told. The main reason to blank is personal data law (PDPA), not space.
- The 12 months is waiting for management to confirm.

### D17. A postage DO is locked once it has a tracking number

- The ERP refuses edits to lines, quantities, warehouse and address, and a cancel by staff, on a postage DO with `courier_order_ref` set.
- The TMS sets `courier_order_ref` just before it asks the courier, and empties it when the courier surely has no order. So a DO is also locked while the courier has not said whether it has the order (owner, 2026-12-23).
- Staff may not change the status of a postage DO in the ERP either (owner, 2026-12-23). A DRAFT becomes Confirmed only when it has a courier tracking number. Every other staff status change is refused for now. Staff may still cancel a draft that was never sent to the courier.
- To change it: cancel the courier order (before pickup), which cancels the DO too, then make a new parcel. The courier refuses an order ref it has seen, so the DO cannot be used again.

### D18. WhatsApp goes straight to Houzs Connect

- The TMS sends the tracking link to the customer at pickup, once per SO (D21), and the parcel note to the delivery man on each scan. It calls Connect directly, with no ERP step.
- TMS Cloudflare secrets for the Connect URL and key. Unset means no send, which is the off switch. Every send is logged in `tms`.
- Connect needs one change: accept the TMS key and the two message types. It must also say whether WhatsApp took the message, and never send the same request twice. `docs/connect-contract.md` holds the call.
- The WhatsApp to the delivery man (spx-15, owner, 2026-12-28):
  - The scan that packs a parcel sends one, to the delivery man of the warehouse where the courier collects it. A second scan sends none.
  - When it cannot be sent, the parcel is packed all the same and the phone shows it red. The TMS tries again by itself every 15 minutes, until the courier collects the parcel or it is cancelled, also after the pickup time. Nobody has to scan again.
  - Sent means that WhatsApp took the message, not that he read it.
  - A scan while there is no delivery man, or while WhatsApp is switched off, never sends one later.
  - The phone does not show his number, because only the people of the settings may see it (D10).
- Fact checked: the ERP's own "Delivery Completed" WhatsApp fires only with real proof of delivery (signature, photo or GPS), so endpoint 6 does not trigger it.

## Running

### D19. Hourly status check, as a setting

- A Cloudflare cron fires every 15 minutes. Each run reads the interval from TMS settings (default 60 minutes) and skips if a check is not due.
- Each company sets the interval itself, from 15 minutes to 24 hours, with `statusCheckMinutes` (owner, 2026-12-28). A check counts as due 5 minutes early, because the cron never fires at the exact second.
- Each check asks for the status only of parcels not yet DELIVERED or CANCELLED. It asks for missing fees longer (D24). A DO that someone is working on is left for the next check, and so is one that cannot be saved, which is logged.
- Every run, whatever the interval, also finishes bookings that stopped half way (owner, 2026-12-23): a DO the courier has not answered for, a DO with a tracking number that the ERP has not confirmed, and a booking job the queue lost. The same check runs once right after every deploy.
  - The last step of the staging deploy workflow starts it, with a message in the status queue (owner, 2026-12-30). It uses the Cloudflare token that already deploys, so there is no new secret and no new public address. The token needs the right "Queues Edit". The production deploy must do the same.
  - It is the same work as a run of the timer, so the courier is asked for statuses only when that is due. A check that could not be done is delivered again by the queue.
  - Nobody is signed in, so `COMPANIES` in `wrangler.jsonc` lists the companies to check, by the ERP's id and code (owner, 2026-12-24). An empty list switches the check off, and production stays empty until go-live. A test fails when a company has a courier switched on but is not in the list.
  - The ERP records these calls as `system:cron`. When the TMS cancels an order here, `courier_cancelled_by` stays empty.
  - A booking job counts as lost after 15 minutes, because the queue stops trying after about 6. It goes back in the queue in the name of the person who pressed the button, with what that person filled in.
  - A DO belongs to its last booking until that is done (owner, 2026-12-24). Until then staff are not asked for a slot, not even after "Try again now", because the TMS books it by itself. Only when no booking is waiting and the courier has no order is the DO an open draft again and red, and staff pick a slot. The draft is opened and that text is saved in one step. A reason that is already on the DO is never replaced by it.
  - Before a job books a DO, it takes the turn of that DO and looks whether staff booked it again since. If so, it leaves the DO to the later booking, so old details never replace new ones, also when the job has been running for minutes. Only the later press counts (owner, 2026-12-24). A DO that already has its answer in the job is not done again. A later press that only answered "This parcel is being booked right now", or that it was booked again after it, left the DO to another booking, so it does not count.
  - DOs that fail together are tried one by one, so one bad DO never stops the others of the same press. Each is in the answer as soon as it is done (owner, 2026-12-24).
  - A booking that fails each time is given up after `booking_retry_minutes`: 60 unless the company chose another time, from 30 minutes to 24 hours (owner, 2026-12-24). It is tried once more, then IT is told, and then the DO is red with "This parcel could not be booked. IT has been told. Please try again later." While IT cannot be told, it is not given up. A DO the courier may have an order for is never called "not booked". When staff booked the DO again in the meantime, its own reason stays.
  - One run of the Worker (a press, a delivery of the queue or a run of the timer) makes at most 30 calls to the ERP (owner, 2026-12-24). Cloudflare allows 32 Worker invocations in one run, and a later call fails as if the ERP did not answer. A queue or the timer is one of them, and the TMS beside the database is another (D22), so 30 is the most.
    - The TMS counts its calls and stops before the limit. A DO it has no calls left for gets no result and is not red for it. It stays with the press that asked for it, never goes back to an earlier one, and staff are not told that it is being booked. The next delivery of the queue, or the next run of the timer, carries on with it.
    - The TMS asks the ERP to confirm at most 20 DOs in one call (endpoint 9), one call after the other (owner, 2026-12-29). The ERP needs about half a second for each DO, and the TMS waits 20 seconds, so 100 DOs in one call would get no answer in time. When a call gets no answer, only its DOs wait for the next try.
    - The timer takes its work in a new order in every run, so work that uses up the calls each time never keeps the rest waiting for good.
  - When the timer itself fails on a DO, IT is told the first time, once for each DO, and every run tries again (owner, 2026-12-24).
  - When nobody waits for the answer, staff hear by the ERP's bell what they would have read in it (owner, 2026-12-24): the TMS cancelled the parcel, and why; or the courier has an earlier order, so another pickup day or other details count. The bell rings once for each DO (endpoint 8, `COURIER_PROBLEM`). Until it has rung, the text stays on the DO and every run tries again. A DO that staff cancelled themselves rings no one.
    - The text is on the DO before the answer is saved. It goes only when the answer is saved within the 10 minutes, or when the bell has rung, so a run that is cut off in between never keeps it from staff (owner, 2026-12-24).
    - When ringing breaks, only the log says so and no DO is booked again for it (owner, 2026-12-24).
    - A bell that reached nobody, because nobody has the right to get it, did not ring (owner, 2026-12-24). The same goes for the bell to IT.
    - An ERP that does not answer never replaces that text (owner, 2026-12-24).
    - Nobody waits any more 10 minutes after the press, because the screen then stops asking (owner, 2026-12-24).
    - What staff asked for last is taken from their last press, also when that booking never reached the courier.
    - A DO that the TMS cancelled is not red while the bell cannot ring. D5 stays as it is (owner, 2026-12-24).
  - A cancelled DO whose parcel the courier has already collected says "Please contact the courier" once, and is then left out, because only a person can solve that.
- The webhook finds the company by the start of the DO number that SPX sends back: `HC-` for HOUZS, `2990-` for 2990. The start is in `COMPANIES`. A number with an unknown start is logged, and the TMS never guesses the company (owner, 2026-12-24).
- Staff cancel a parcel with `POST /api/tms/parcels/cancel` and a reason of at most 500 characters (owner, 2026-12-24).
  - One DO at a time, answered at once, without the queue. It cannot be undone: the courier has no way back and refuses a used order ref, so staff make a new parcel. The screen asks staff to confirm.
  - A packed parcel that the courier has not collected can be cancelled. A draft that was never sent to the courier is cancelled in the ERP. While the courier has not said whether it has the order, or someone else is working on the DO, staff try again later.
  - The courier is asked first. When it says no, the DO goes on as before and staff read why.
  - When the courier does not answer, the DO is red and the TMS goes on by itself: every run asks the courier first, and cancels again when the order is still alive. If the courier has collected the parcel by then, or says no, it is not cancelled and the ERP's bell tells staff.
  - When the courier answers a cancel with an error of its own, IT hears it by the bell the first time, once for each DO, with the courier's words (owner, 2026-12-24). After that only the log says so, while the TMS goes on trying. When the courier has answered yes or no, IT hears that too. That last bell is tried once; when it does not ring, only the log says so.
  - The ERP's screen waits 45 seconds for the answer, so what the TMS answers after 40 seconds counts as not read: the bell tells staff that the parcel was not cancelled (owner, 2026-12-24). It rings for each press that failed, so the text names the time.
  - "Not cancelled" is never replaced by something else that staff must know about the DO, such as another pickup day or an ERP that refuses the pickup. They read both (owner, 2026-12-24).
  - When the courier has cancelled but the ERP refuses to cancel the DO, for example because it has an invoice, staff read the ERP's reason on the red row and in the answer. When the TMS cancelled by itself, they also read why. When nobody waits, the ERP's bell tells them, once for each DO. Every run asks the ERP again, so the DO is cancelled once the reason is gone, and staff can also press Cancel again.
  - When the courier cancels a parcel that has already left, the ERP never cancels the DO. The TMS asks once. When staff know it, the DO stays red with "Please contact the courier." and is left out of later runs, because only a person can solve that (owner, 2026-12-29). When the courier delivers the parcel after all, the TMS goes on as usual.
  - Cancels that wait for the ERP never use up the calls that new parcels need for their confirmation (owner, 2026-12-24).
  - The request is on the DO before the courier hears it: `courier_cancelled_by` and `courier_cancel_reason` are filled, and `courier_cancelled_at` is empty until the courier has cancelled. They are emptied when it is not cancelled.
- Changes: roadmap decision 18 (every 30 minutes). Requirements section 11 already says hourly.
- A packed parcel that the courier does not collect rings the ERP's bell once for each DO (endpoint 8, `COURIER_PROBLEM`; owner, 2026-12-30).
  - It counts from the end of the booked pickup time, or from the packing when that is later. After 1 day the bell rings. Packing alone does not count, because a parcel can be packed days before its pickup.
  - A parcel that is cancelled, or that staff asked to cancel, rings nothing, and neither does one that the courier has collected by any of its statuses (D5). A failed pickup has its own bell.
  - The status stays PACKED and the DO is not red. The parcel list finds these parcels with the filter `PICKUP_LATE`.
  - `tms.pickup_reminders` remembers which bells rang. One that did not ring is tried again on the next run.
- Staff can mark a packed parcel as picked up by hand, but only when its courier has given no answer for 1 day in a row (owner, 2026-12-30). `POST /api/tms/parcels/mark-picked-up`, with a reason of at most 500 characters and the same right as a cancel. The parcel list says in `canMarkPickedUp` when to show the button.
  - Only "picked up" can be set by hand. "Delivered" comes from the courier once it is back.
  - The status check notices the silence. No answer means that not one parcel of the courier got one: no reply in 30 seconds, a reply we cannot read, an error of the courier's own system, or a refused login. "No such parcel" is an answer. One answer ends the silence, and so does a check with no parcel of that courier left to ask about. A message on the webhook does not end it, because it does not show that the courier answers when we ask.
  - On a press the TMS asks the courier once more. When it answers, its status is used and nothing is marked.
  - Otherwise the DO becomes IN_TRANSIT at the time of the press, under our own code `MARKED_BY_STAFF`. It is kept as a step with the source MANUAL, and the ERP hears it like any pickup. The tracking link goes to the customer as usual. `tms.manual_pickups` keeps who, when and why.
  - It cannot be undone, so the screen asks staff to confirm.
  - When the courier is back, a status that shows it has the parcel replaces the mark, also when it is from before the press. From then on the mark is no step any more in what staff and customers see.
  - BOOKED, or a failed pickup from before the press, does not replace it: the parcel stays IN_TRANSIT, and staff check it with the courier. The bell for the failed pickup still rings.

### D20. The TMS repo migrates the `courier_*` columns

- TMS migrations create the `tms` schema, its enums and tables, the `tms_app` login and grants, and add the `courier_*` columns to `scm.delivery_orders`.
- History is kept in `tms.schema_migrations`, apart from the ERP's.
- Order: the ERP's `delivery_type` migration runs before the TMS grants migration, on staging and on production, because the grants name that column.
- Before the first TMS migration runs on production, the ERP's nightly backup and local snapshot must also dump the `tms` schema, and the restore guide must create the `tms_app` role. The `courier_*` columns use types from `tms`, so a backup of `scm` alone can no longer restore `delivery_orders` (tested 2026-12-22).
- `npm run migrate` runs each file once, in name order, one transaction per file. It refuses a file that was changed after it ran, and two runs at once wait for each other. It gives up after 5 seconds if it cannot get a table lock, so it does not hold up the ERP.
- `npm run migrate:reverse -- <file name>` reverses only the migration that ran last (owner, 2026-12-22). The typed name must match it. The reversal and its history row go in one transaction, under the same lock and 5-second limit, so the file can run again afterwards. It refuses a file marked IRREVERSIBLE and a file that was changed after it ran. Reversing the grants migration also drops `tms_app`, so its password must be set again.
- Both commands always require TLS, except for `localhost` and `127.0.0.1` (owner, 2026-12-22). This is the ERP's rule in `pg-ssl-mode.mjs`, and an `sslmode` in the address cannot change it.
- Both commands check `MIGRATION_DATABASE_URL` before they connect, and never print an address they cannot read, because it holds the password. Special characters in the password must be percent-encoded. Only the user name, password, host, port and database name are used; anything after `?` is ignored.
- Migrations use no named prepared statements, so any Supabase address works, the shared pooler in transaction mode included (owner, 2026-12-22).
- A REVERSAL block is one unbroken run of `--` lines and holds the SQL that undoes the migration. `npm run check:migrations` refuses a block with a gap before more comment lines, because everything after the gap would be left out, a second block, because only the first one runs, and a block without SQL. A file marked IRREVERSIBLE needs no block (owner, 2026-12-22).
- The database tests drop whole schemas, so they run only on the database `houzs_tms_test` on `127.0.0.1`, named in `TMS_TEST_DATABASE_URL`.

### D21. Tracking links

- `tms.tracking_links`: `id`, `company_id`, `so_doc_no` (the ERP's SO key), `code` (unique, about 22 random characters), `created_at`, `revoked_at`.
- Created the first time somebody needs it: when the first parcel is collected, or when the ERP asks for it (changed 2026-12-28). Only for a company in `COMPANIES`, because the page finds the company through that list. A revoked link stops working, and a new code can be issued.
- A parcel with goods of several SOs (owner, 2026-12-23):
  - Its SOs come from `soNumbers` of endpoint 1 (D15), never from `so_doc_no` on the DO, which names one SO at most.
  - Each of its SOs has its own link and gets its own WhatsApp, so such a parcel can send several.
  - Each SO is sent its link once only, however many parcels it has. Only a message that WhatsApp took counts. After a failed one the TMS sends again by itself every 15 minutes, until the SO's collected parcels are delivered (owner, 2026-12-28; before, it waited for the SO's next parcel). It does not send while the parcel is in trouble.
  - When a link is revoked and gets a new code, the TMS does not send the new link by itself. Staff decide.
  - Each SO's page shows every item in the parcel. An item of another SO is marked with that SO's number. An item that comes from no SO is shown without a mark.
- One page for each SO, with its lorry deliveries and its parcels (owner, 2026-12-28):
  - The page is the ERP's. It asks only the ERP, and the ERP asks the TMS over the service binding whose link it is (`contracts/tms-internal.openapi.json`) and takes the parcels from `parcel-steps`. The lorry part is the ERP's own.
  - A parcel in trouble shows "Delivery delayed. Our staff will contact you.", never what went wrong. Staff see the real status as before.
  - The link stops working 30 days after everything on the SO is delivered. The ERP decides that, because only it knows about the lorry.
  - The ERP puts the same link in the lorry's Driver Info message.
  - The link to the customer goes out on the 15-minute timer (D19), and only while `TRACKING_PAGE_URL` is set.
- The page shows the SO number, item names, parcel count, each parcel's status and tracking number, and dates. No name, phone, address or price.

### D24. One interface for every courier, and a fake courier (owner, 2026-12-22)

- The rest of the TMS uses the `Courier` interface in `src/courier/courier.ts` and never sees a courier's codes, units or field names. A new courier is a new adapter.
- Eight actions: pickup slots, fee estimate, create, find, cancel, labels, actual fee, read a status push. Each adapter also states its limits and lists its status codes with our status (D5) and the words staff see.
- Units are sen, grams and mm. The adapter converts.
- Batches take any number of parcels; the adapter splits them to the courier's maximum. Every parcel gets its own result.
- A failure is DATA (Purchasing fixes it) or SYSTEM (IT). Anything unclear is SYSTEM.
- Create and cancel can also answer "not sure", when the reply is lost or the order ref is already used. The caller looks the parcel up by its order ref before trying again, so nothing is booked twice.
- "The courier has no such order" and "the courier could not be asked" are different answers.
- Labels come back as a file, not a link, because SPX's links expire after 30 minutes or 10 opens.
- Create checks the pickup slot against the courier's current list. The courier's own slot id stays inside the adapter, so D4 needs no column for it.
- Weight must be over 0.1 kg, not equal to it, as SPX's own documentation says.
- The fake courier keeps its orders in `tms.fake_courier_orders`, added in the migrations step, with `company_id` like every table. It holds no customer name, phone or address. Until then only the tests keep orders, in memory.
- The fake uses its own status codes, not SPX's numbers, so code that relies on SPX codes fails in tests. Customer postcodes 00001, 00002 and 00003 give a data failure, a system failure and a lost reply.
- Which courier (owner, 2026-12-23):
  - `ACTIVE_COURIERS` in `wrangler.jsonc` lists, per company code, the couriers for new orders. Several may be on at once and staff pick one. A company that is not listed gets "Courier is not available yet, please contact IT." Phase 1 is HOUZS only. An empty list is the off switch. It stops new orders only: an order the courier already has can still be finished (owner, 2026-12-23). A draft that is booked while it is off is red with that same text.
  - A parcel that has an order keeps its own courier (`courier_code`), whatever the list says.
  - Staff never see the fake courier. No API answer, tracking number or label names it. On staging the screens show SPX and the fake does the work, because SPX is in `SIMULATED_COURIERS`; the database keeps `FAKE`. Production never simulates, and a test fails if its config does.
- Creating a courier order (spx-10, owner, 2026-12-23):
  - One button, two calls: `POST /api/tms/parcels` makes the drafts, `POST /api/tms/parcels/book` asks the courier. `GET /api/tms/couriers` gives the couriers and pickup slots. `contracts/tms.openapi.json` holds the fields.
  - The order ref is the DO number, which is unique across companies. Booking again is always safe: the TMS first asks the courier for that ref.
  - Before the courier is asked, the TMS saves the attempt with the exact order as NOT_SURE. An attempt without an answer after 5 minutes was cut off, and the DO can be booked again.
  - When the courier did not say, staff see "SPX has not confirmed this order yet. The TMS will check again by itself." The row shows this from the moment the courier is asked, so a booking that is cut off shows red. This is the one time staff see "not sure", which changes the review of PR 6 below.
  - "No such order" within a minute of a "not sure" stays "not sure", because SPX can be slow to show a new order. The minute starts when staff get the answer, not when SPX was asked.
  - The same goes for an order that has a tracking number. Within a minute of the booking, "no such order" keeps the row red with "the ERP is not updated yet", and the ERP is not asked. Only after that are staff told to contact IT (owner, 2026-12-24).
  - When the courier has the order but the ERP does not answer, the tracking number is kept and the row is red. The row is red from the moment the tracking number is saved until the ERP confirms, so a cut-off in between shows too. Finishing it later asks the courier first and calls the ERP only when the courier says the order is alive, so stock is never deducted for a cancelled order. Without an answer the row stays red (owner, 2026-12-24).
  - When the ERP then says the goods are gone, the TMS cancels the courier order and the DO. When the reply to the cancel is lost, the TMS looks the order up.
  - When the goods are gone but the courier has already collected the parcel, it counts as sent: the ERP moves the DO to IN_TRANSIT and deducts the stock, even below zero.
  - A SYSTEM failure rings IT once, until a create works again. So does a "not sure" that the look-up cannot settle, the first time. DATA failures ring no one.
  - A locked DO is always looked up at the courier first, whatever its ERP status. If the courier has the order: a cancelled DO gets its courier order cancelled, any other DO keeps the tracking number. If not, the DO is unlocked.
  - When the courier turns out to have an order from an earlier attempt, that order is used. Its pickup day, weight, size and value come from the courier's own answer. What the courier does not say comes from the TMS's attempts, only when they all agree. The TMS never guesses: without a pickup time the slot is emptied and staff are asked to check it. Staff are told the real pickup time, and that their new slot or details were not used (owner, 2026-12-24). "Try again now" sends no slot, so there the ones they chose last count. A button to change an order at the courier comes later.
  - When an order found this way was already collected or delivered, the TMS saves its statuses and brings the ERP up to date (endpoints 5 and 6).
  - Finishing an order needs no pickup slot and works while the courier is switched off. Staff get a "Try again now" button, and the check of D19 does the same by itself. A slot is asked only when the courier turns out to have no order (owner, 2026-12-24).
  - Red has two kinds (owner, 2026-12-24). The TMS fixes it by itself: a booking cut off, a lost reply, the ERP not updated; the message says so. A person must act: the courier refused, or a problem status.
  - Address line 1, postcode and state must be filled. A line 1 under 5 characters or without any letter is refused too (owner, 2026-12-24). The ERP gets its own check, as its own task.
- One at a time (owner, 2026-12-24). Everything that touches the same courier order takes turns: staff's button, the webhook and the check of D19. Different DOs run at the same time.
  - `tms.parcel_turns` holds who is working on a DO. The turn ends after 5 minutes, is extended at every step and is deleted when the work is done. Every save first checks that the turn is still its own.
  - A DO that is taken is tried again later, and nothing is lost. No order of arrival is promised.
  - The webhook saves its message, answers 200, and then works from a queue under the same turns (owner, 2026-12-28).
    - The address is `/api/tms/webhooks/spx`, and the queue is `houzs-tms-status`, with `-staging` behind it on staging. The queue only says which message to work on.
    - A signed message that cannot be read, or that belongs to no company, gets its 200 too and is logged. A wrong signature gets 401, and nothing of it is kept.
    - When the queue does not take the message, it is worked on right away. What is still open after 15 minutes is done by the timer (D19).
    - For a message about a DO whose create reply was lost, the TMS first asks the courier for the order. When the courier does not show it and the DO was given up, the message itself is the proof: the DO gets that order, if its number matches and the TMS did try to make the order. A message about another tracking number than the DO has is logged and put aside.
    - The ERP records these calls as `system:webhook`.
  - Several DOs are always locked in the order of their ids, so two people never block each other.
- Booking in the background (owner, 2026-12-23):
  - `POST /api/tms/parcels/book` saves a job, puts it in a Cloudflare Queue and answers at once. The screen asks `GET /api/tms/parcels/bookings/{jobId}` every few seconds until it is finished.
  - When the queue does not take the job, the request books by itself and answers with the results.
    - For a DO that is taken it answers "This parcel is being booked right now" only while the last booking of that DO before it is still open, or when staff only pressed "Try again now". A booking that left the DO to another one does not count. Otherwise nobody would book the DO, so the job stays open for it and the check of D19 does it (owner, 2026-12-24).
  - When a parcel was booked again after a job was made, the job answers "This parcel was booked again after this. Please check the later booking." for it (D19).
  - A job that stops half way, or meets a DO that is taken or was cut off, is delivered again up to 12 times, 30 seconds apart, and does only the DOs that are left. That is longer than the 5 minutes a turn lasts. After that the check of D19 finds it. Pressing the button again is safe at any time.
  - The log of a stopped booking names the DOs and never the customer.
- `test/courier/courier-contract.ts` holds the tests every adapter must pass, the fake and SPX.
- The SPX adapter is built before the API key arrives, from SPX's public API pages (owner, 2026-12-23), so the key only has to be put in, tested and switched on. Until then it is tested against a stand-in for SPX that checks our signatures.
  - The SPX address is in `wrangler.jsonc`: SPX's test system for staging, the real one for production. The login is four Cloudflare secrets: `SPX_APP_ID`, `SPX_APP_SECRET`, `SPX_USER_ID` and `SPX_USER_SECRET`. The app secret also checks SPX's webhook messages.
  - When SPX refuses a create or cancel, the adapter looks the parcel up before it answers "failed". If it cannot look, it answers "not sure".
  - An internal SPX error (99xxx), a lost reply or an answer that leaves a parcel out is "not sure" for create and cancel.
  - Fees are asked one parcel at a time, because SPX documents no order id in that request. Names, phones and items are not sent for a price.
  - Review of PR 9 (owner, 2026-12-23):
    - A fee without a weight is kept, because SPX's own fee message example has no weight. `billedWeightG` is then null. When the DO is written later, an empty weight must not replace the weight already there. No fee, or a fee of 0, still means "not charged yet".
    - When SPX has no actual fee and the parcel's last code is 1001, 5001 or 7001, it was not picked up, so the answer is "not charged yet". At any other code a missing fee is a SYSTEM failure. A fee SPX does give is always kept.
    - At most 6 requests are open to SPX at once, across all actions. The time stamp, the signature and the 30 second limit start only when a request is really sent.
  - One label file holds at most 30 parcels. SPX's pages say 30 in one place and 100 in another. Parcels over 30 come back as "print in the next batch".
  - SPX can take a second or more to show a new order, so "no such order" just after a "not sure" create is not final. Sending the same order ref again is safe while SPX refuses used refs.
- Printing AWBs (spx-12, owner, 2026-12-28) is `POST /api/tms/parcels/labels` with up to 100 DO ids. `contracts/tms.openapi.json` holds the fields.
  - One answer holds both the files and the parcels without a label. The good ones are printed, and staff read for each of the others why it has none. One bad parcel never stops the rest.
  - A parcel that the courier has but the ERP has not confirmed is still a DRAFT and may be cancelled, because the goods can be gone. Staff read this and choose whether to print it anyway (`canPrintAnyway`, then `printAnyway`).
  - The same goes for a parcel that staff asked to cancel while the courier has not answered yet (owner, 2026-12-28).
  - When the courier fails with a SYSTEM failure, the ERP's bell tells IT, at most once a day for each company and courier (endpoint 8, `CREATE_FAILED`). A DATA failure rings no one. A bell that does not ring never holds back the labels.
  - The TMS splits the press by courier and then by 30, and asks each parcel's own courier (`courier_code`). 45 parcels of one courier are two files, so the print dialog opens twice. The files are not joined into one.
  - It is not recorded who printed what, or when. The TMS only knows that a file was fetched, not that paper came out. The scan that makes a parcel PACKED is the record, and printing again does no harm.
- Scanning AWBs (spx-14, owner, 2026-12-28) is `POST /api/tms/parcels/scan` with the tracking number and the warehouse the person works in. `GET /api/tms/parcels/to-pack` lists the parcels the courier has not collected, by all their statuses, as D5 says. `contracts/tms.openapi.json` holds the fields.
  - A waiting parcel becomes PACKED, with who scanned it first and when. The stock never moves, and no ERP status changes.
  - A second scan only says when the parcel was packed. Every scan of one of our parcels is a row in `tms.courier_scan_log`, also one that packs nothing.
  - A cancelled parcel is not packed, and neither is one that staff asked to cancel while the courier has not answered. Staff read that they must not give it to the courier.
  - A parcel the courier has already collected stays as it is. A barcode that is not one of the company's parcels changes nothing.
  - A parcel that the courier has but the ERP has not confirmed can be packed. After a failed pickup the scan is recorded and the DO stays red.
  - The ERP does not record where a person works, so staff pick the warehouse once and the phone remembers it. A parcel of another warehouse is packed too, and staff read where the courier collects it and that it does not belong with the parcels here.
  - The page shows how many are left now, never a total for the day, because new orders come in all day. A parcel nobody scanned on an earlier day stays in the list.
  - Both answers show the customer's name and the goods, and no phone, address or price. They open without the ERP, which they wait 3 seconds for.
- Fees (spx-17, owner, 2026-12-28). They are shown and stored only: never posted to accounts, and never charged to the customer.
  - `POST /api/tms/parcels/fee-estimates` gives the courier's estimate for up to 100 parcels before their drafts exist, so the ERP's page sends the customer's address and postcode, and no name or phone. `contracts/tms.openapi.json` holds the fields. It saves nothing. The estimate on the DO is the one the courier gives when it makes the order.
  - A parcel without an estimate shows why, and can still be booked. When the courier itself fails for six parcels and prices none in between, the rest are not asked, so staff do not wait for each one.
  - The actual fee and the billed weight come with the courier's messages. The newest message counts, also when the courier changes the fee later.
  - For a collected parcel without a fee, the status check (D19) also asks the courier, delivered parcels too. It stops 30 days after it first asked. A fee that came is not asked for again.
  - A fee over 20% above the estimate is red, and the bell rings once for each DO (endpoint 8, `COURIER_PROBLEM`). Exactly 20% is not over. A lower fee is never red. Without an estimate, or with an estimate of 0, nothing is compared.
  - A red fee does not count in "needs action", because staff cannot clear it.
- Review of PR 6 (owner, 2026-12-22):
  - A used order ref answers "not sure" before any other check. The TMS looks the parcel up itself; staff see "not sure" only when that look-up has no answer either.
  - A phone number with an extra 0 is refused, not corrected.
  - Phone lengths follow the ERP's rule: after the 0 or 60, a mobile has 9 or 10 digits and a landline 8 or 9. A wrong length that still fits this rule is accepted.
  - One item with a bad quantity or no name refuses the whole parcel.
  - A cancel that meets a pickup answers "failed, too late".
  - Testers can move a fake parcel to any status, including after a cancel.
    - The address is `/api/tms/test/parcels/status` (owner, 2026-12-28). The TMS then works on it like on a real message of the courier: the DO, the ERP and the bell. Where no courier is simulated it answers 404 to everyone. `contracts/tms-test.openapi.json` holds the fields.
  - Testers can make the fake courier give no answer, to try "mark as picked up" of D19 (owner, 2026-12-30).
    - The address is `/api/tms/test/courier/outage`. It needs the right to manage couriers, and answers 404 where no courier is simulated.
    - While it is on, every question to the fake courier fails, for everyone in that company. The TMS counts it as silent for one day already, so the button shows at once.
    - It ends when a tester switches it off, or by itself after 1 hour. Switching it off also removes the button. When it ends by itself, the button goes with the next status check that gets an answer.
  - Testers can get an SO's tracking code, to open the customer's page of D21 while Connect is not set up (owner, 2026-12-30).
    - The address is `/api/tms/test/tracking-links`. It gives the same code as the ERP gets, and makes it when there is none. It sends no message. It needs the right to manage couriers, and answers 404 where no courier is simulated.

## Repo

### D22. Repo, Workers, CI and tools

- GitHub `Houzs-IT/houzs-tms`, public (owner, 2026-12-21). It was first agreed as private, but `Houzs-IT` is on GitHub's free plan, which gives private repos no branch protection or rulesets. Public gets protection for free. The code holds no secrets; the endpoint names, access rules and this record are readable by anyone.
- `main` is protected by a ruleset: changes only through a PR, no force-push, no deletion. Once CI exists, its checks become required before merging.
- Commits use the author's GitHub noreply email, never a personal address.
- No frontend. The courier screens live in the ERP frontend and call `/api/tms/*`.
- Folders: `src/` (`auth`, `courier/fake`, `courier/spx`, `routes`, `erp`, `connect`, `db`, `cron`), `migrations/` (`YYYYMMDDTHHMM_name.sql`), `scripts/`, `test/`.

| | Production | Staging |
| --- | --- | --- |
| Worker | `houzs-tms` | `houzs-tms-staging` |
| Route | `erp.houzscentury.com/api/tms/*` | the staging ERP host `/api/tms/*` |
| Database login | `tms_app`, own Hyperdrive | the same, on staging |
| Booking queue | `houzs-tms-booking` | `houzs-tms-booking-staging` |
| `ACTIVE_COURIERS` | none, then SPX for HOUZS | SPX for HOUZS |
| `SIMULATED_COURIERS` | always none | SPX, until its key arrives |

- Query caching is off on both of the TMS's Hyperdrive configs (owner, 2026-12-23). It is on by default and can give an answer up to 75 seconds old, so a parcel just booked could still show as not booked.
- The TMS uses at most 10 database connections on staging (owner, 2026-12-29) and 5 on production (owner, 2026-12-30). The limit is set on each Hyperdrive config, on production before the first use.
  - The ERP and Connect use the same database server, and when its connections run out, all of them stop. With 5, the TMS keeps production under the ERP's warning line, which is 70% of the connections.
  - When all 5 are in use, the TMS waits for a free one, so many bookings at once take longer. The production shadow run shows whether 5 is enough.
- The TMS runs beside the database, in Singapore, as the ERP does: `placement` in `wrangler.jsonc` (owner, 2026-12-30). Every step of a booking asks the database, so distance counts many times.
  - Cloudflare places only the public entrypoint, not the queues and the timer. So these hand their work to the TMS itself, over the service binding `SELF`, and wait for the answer. The ERP's internal entrypoint runs where its caller runs, so its part of the work moves to Singapore too.
  - The address is public, so each request carries the time and an HMAC over the time and the body, made with `SESSION_SIGNING_KEY`. There is no new secret.
  - Work that cannot be handed over is tried again, like any other message of a queue. Trying again is safe, because each DO has its turn (D24).
  - The log line `background-work` says where the work ran and how long it took.
  - `SELF` comes with the database: staging has it, and production gets it together with its Hyperdrive config. A test fails when one is there without the other.
- CI on every PR: typecheck, tests, migrations on a real Postgres 17, lint, file size (new files at most 2,000 lines), company scope, no prose comments, `courier_*` only on `scm`, migration header (`-- REVERSAL:` or `IRREVERSIBLE - <why>`), secret scan, and every database client wrapped by `egress-tracking`.
- Merging to the `staging` branch migrates and deploys staging. Merging to `main` deploys nothing (owner, 2026-12-29). Production is a manual run. Migrations run before the Worker deploys, with a separate migration login kept in GitHub secrets.
  - Staging deploys by itself on every merge to `staging` (owner, 2026-12-29). It can also be started by hand, on `staging` only. The CI checks run first, on the merged code, and nothing changes on staging unless all of them pass.
- Tools: Hono 5, TypeScript 7.1.2, oxlint 1.98 with the `tsrs` type checker, Vitest 5 with `@cloudflare/vitest-plugin`, postgres.js 3.4, Wrangler 4 (Worker types from `wrangler types`, not `@cloudflare/workers-types`), Drizzle 0.45 with hand-written SQL migrations, `egress-tracking` v0.1.4 (the version the ERP runs), `@houzs-it/auth` v0.2.0 (D11).
- Why these versions: the latest that fit. postgres.js 4 is not yet supported by `egress-tracking`. Linting uses oxlint because `typescript-eslint` stops below TypeScript 6.1 (owner, 2026-12-22). oxlint calls its JS plugin system alpha and the house rules run on it, so versions are pinned exactly and `scripts/oxlint/config.test.mjs` fails if the rules stop loading. Cloudflare's old test runner `@cloudflare/vitest-pool-workers` is deprecated; its successor `@cloudflare/vitest-plugin` supports Vitest 5 (changed 2026-12-21, scaffold PR). If the first CI run shows a real problem, Hono 4 is the fallback; for linting it is TypeScript 6.0.3 with ESLint 10 and `typescript-eslint`.

### D23. How documents are kept

- This file is the record. Older documents get a pointer line to the decision, not a rewrite.
- New ERP and Connect work from these decisions is added as tasks next to spx-01 to spx-22.

## Open

| Item | Who |
| --- | --- |
| Is 12 months the right time to keep the courier snapshot (D16)? | management |
| Should postage customers get a "delivered" thank-you WhatsApp? | management |
| WhatsApp template approval for the two message types | Connect team (already noted in spx-15) |
| `houzs-connect` is a public repo and handles customer WhatsApp | whoever owns it |
| Last typed weight and size per item: ERP or TMS? | owner, when spx-01 is split |
| SPX's fee check lists city and state as required, but its create call works them out from the postcode. D4's sender settings hold neither. Does the fee check work without them? | test when the SPX key arrives (spx-21) |
| SPX's create call contradicts itself on the customer's state and city: its table makes them mandatory, its note asks to leave them out, and its example sends them empty. The adapter leaves them out. Does SPX accept that? | test first when the SPX key arrives (spx-21) |
| SPX's pages do not show a Malaysian pickup slot, its webhook headers, or the exact error for a parcel already cancelled or not charged yet. The adapter follows the Thai examples and looks the parcel up when unsure. | test when the SPX key arrives (spx-19 to 21) |
| SPX's Update Order page says the pickup time and sender can change until pickup. Its older flowchart is stricter: those only until the pickup is assigned, after the pickup only COD and the customer's phone and at most 3 times, and nothing once the parcel has reached the destination branch. SPX also does not say whether a postcode or the parcel value can change, or whether the return address and COD survive a change. | test when the SPX key arrives, before the TMS can change an order |
| SPX's route list may not hold the current status yet. The TMS then gives that status the time of the last route, and leaves it out when a message about it is saved already. When the message comes after that, staff see the step twice. Does SPX do this? | test when the SPX key arrives (spx-21) |
| SPX's pages do not name the unit of the expected delivery days (`edd_min`, `edd_max`). The TMS reads them as Unix seconds, like the other times. Anything else counts as "SPX did not say". | test when the SPX key arrives (spx-21) |
| The ERP's nightly backup and local snapshot do not include the `tms` schema yet (D20). | ERP task, before the first production migration |
| Does SPX send a message a second time when it got no answer, and is the time in a fee message that of the fee? The TMS takes the fee of the message it received last, so a late repeat could bring an old fee back. | test when the SPX key arrives (spx-21) |
| SPX's Track Order gives the pickup day as `pickup_time`, which the TMS reads as Unix seconds. Its pages do not say so. Anything else counts as "SPX did not say". | test when the SPX key arrives (spx-21) |
| Can a parcel be cancelled after Pickup Failed (5001)? SPX's pages say only an order waiting for pickup or drop off can be (13002), and do not name this case. The fake courier refuses it (owner, 2026-12-29), so staff read why and contact SPX. If SPX refuses too, decide what happens to the DO and its stock. | test when the SPX key arrives (spx-21), then owner |
| How long after a "not sure" can SPX still show a new order? The TMS waits one minute. | test when the SPX key arrives (spx-21) |
| On production, calls to `/api/tms/*` do not reach the TMS yet. They end at the ERP's Worker, which must pass them on over a service binding before its own sign-in check, with `X-Forwarded-Host` kept, as it does on staging since 2026-12-29. SPX's messages to `/api/tms/webhooks/spx` have no sign-in at all. | ERP task, before the first try on production |

## Build order

1. This record, with pointer notes and new tasks.
2. Repo scaffold and CI, run green once.
3. Auth.
4. Courier interface and fake courier, with tests.
5. Migrations.
6. SPX adapter from the public API pages, ahead of the key (moved up by the owner, 2026-12-23).
7. Endpoints in task order spx-09, 22, 10, 11, 12, 13, 14, 15, 16, 17, 18.
8. When the API key arrives: put the login in, register the webhook address, run the whole flow in SPX's test system, answer the open SPX questions, then switch on (rest of spx-19 to 21).

Before step 2 the owner creates the GitHub repo, and later the database logins, Hyperdrive configs, and Cloudflare secrets.
