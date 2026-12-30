# Contract: the ERP's internal endpoints for the TMS

The nine endpoints of D15, which the ERP builds and the TMS calls.

- Shapes (paths, headers, request and response bodies, error codes, examples): [`contracts/erp-internal.openapi.json`](../contracts/erp-internal.openapi.json), OpenAPI 3.2. It is the only copy; this file does not repeat it.
- This file holds the rules a schema cannot hold.
- Where either disagrees with `docs/decisions.md`, the decision record wins and the contract is fixed.

The ERP builds each endpoint in its own PR (tasks `erp-ep1` to `erp-ep8`). The TMS builds one client for all of them. CI lints the spec, and checks every example against its schema, with `npm run check:contract`.

## Reaching the ERP

- Base path `/internal/tms`, on the ERP Worker, through the Cloudflare service binding only (D12). The ERP does not serve these paths to the public internet.
- The ERP mounts these routes before its user sign-in middleware, like its `/api/sync/*-mirror` routes, and checks the token itself in constant time.
- `X-Acting-User` is recorded with "done by TMS" (D12).

## Values

- Money: integer sen (100 sen = RM 1).
- Times: ISO 8601 in UTC with `Z`.
- A DO is its `id` (UUID). An SO is its document number (`doc_no`), because that is the ERP's SO key. A warehouse and an SO line are their `id` (UUID).

## Retries

| Answer | The TMS |
| --- | --- |
| 400, 401 | does not send the same request again at once, and logs it. Work in the background asks again on its next run. The ERP rings IT (below) |
| 404, 409 `not_postage`, 409 `wrong_status`, every 409 refusal of endpoint 4, 409 `idempotency_key_reused` | does not retry; shows or logs the reason |
| 409 `idempotency_in_flight` | asks staff to try again; the screen sends the same key |
| 5xx or no answer | retries the same request with the same key, backing off |

The parcel list is the exception (owner, 2026-12-23): it waits 3 seconds for each call to endpoints 1 and 2 and never retries. It opens without the answer and says so (`soNumbersComplete`), so opening the page again is the retry.

When staff are waiting (creating drafts, booking), the TMS does not repeat a call by itself. The screen says so and staff press the button again (owner, 2026-12-23).

## Safe to repeat

- 5, 6, 7 and 9 are safe by status: a move that is already done answers 200 with `alreadyDone: true` and changes nothing. The courier webhook and the hourly check can both send the same move.
- 4 is safe by `Idempotency-Key`, through the ERP's existing idempotency middleware. A repeat gets the first answer back with header `Idempotent-Replay: true`. The ERP frees the key whenever it created nothing, so a refused or failed create can be tried again.
- 8 is safe by `dedupeKey`.

## Behaviour per endpoint

1. **Postage DO lines.** Up to 100 DOs, the most SPX takes in one batch. An id that is not a postage DO of this company is left out; the TMS treats it as not found. The TMS uses the lines for the courier's item list and declared value.
   - `soNumbers` holds every SO the DO belongs to (D15): the SO of each line that comes from one. The DO header's SO is used only when no line comes from an SO, or the DO has no lines.
   - The TMS sends tracking links to the SOs in `soNumbers`, never to `delivery_orders.so_doc_no` (D21).
   - Each line's `soNumber` is the SO that line comes from, so the tracking page can mark an item of another SO (D21). It is null for a line that comes from no SO; the header's SO is never put there.
2. **An SO's postage DOs.** For the public tracking page (D21). Finds DOs by the same rule as endpoint 1, so a DO with goods of two SOs is in the answer for both. It takes a whole SO number only. D15 lists the customer name; what the public page shows of it is the TMS's choice under D21. No prices. Whether lorry DOs join the list is the open question on spx-16; adding them later is a new field, not a change.
3. **Warehouses.** From `scm.warehouses`, active and inactive, for the courier settings screen.
4. **Create draft postage DOs.**
   - One DRAFT DO per parcel, `delivery_type` `POSTAGE`. Customer, address and phone come from the SO, as Convert to postage left them. `index` is the parcel's place in the request.
   - One transaction: every parcel or none. The TMS checks the parcels before it calls, so a refusal is rare.
   - No stock moves, as the ERP's `asDraft` path already does. A draft uses up no SO quantity (D3).
   - The TMS cannot see stock, item groups or whether an address is confirmed, so the ERP checks them here and refuses with the codes in the contract. The `asDraft` path skips the READY check today; this endpoint must not. `message` is shown to staff, so it names the SO and the item.
   - A confirmed address is one the customer confirmed, or one sent by Convert to postage.
   - SOs with different addresses are refused with `addresses_differ`, `parcelIndex` and the address on each SO (owner, 2026-12-29). Once staff say it is one place, the TMS sends the parcel again with `addressSoNumber`, the SO whose name, phone and address the DO uses. One parcel is named at a time.
5. **Postage picked up.**
   - LOADED (Confirmed) to IN_TRANSIT. `dispatched_at` = `pickedUpAt`. No stock moves; endpoint 9 did that.
   - The ERP's customer email goes out here, not at Confirmed (owner, 2026-12-23). Its "will arrive as scheduled above" does not fit a parcel and needs other words.
   - From DRAFT (endpoint 9 was missed): the ERP does endpoint 9's work first. Never refused for short stock: the parcel has left the building. The ERP records the deduction, as its `confirmShortStock` path does today.
   - From IN_TRANSIT or DELIVERED: `alreadyDone`. From CANCELLED: `wrong_status`.
6. **Postage delivered.**
   - IN_TRANSIT to DELIVERED, `delivered_at` = `deliveredAt`, then the ERP's SO check. `soDelivered` is true when this call made the SO Delivered.
   - From LOADED (Confirmed) or DRAFT (the pickup event was missed): the ERP does endpoint 5's work first, customer email included, with `dispatched_at` = `deliveredAt`. Status only moves forward (D5).
   - The courier sends no proof-of-delivery photo or signature, so the ERP's "Delivery Completed" WhatsApp does not fire (D18).
   - From DELIVERED: `alreadyDone`. From CANCELLED: `wrong_status`.
7. **Cancel postage DO.** After the courier order is cancelled, or for a draft that never got a courier order. DRAFT or LOADED (Confirmed) to CANCELLED; from LOADED the stock is put back (D3). From CANCELLED: `alreadyDone`. From any other status: `wrong_status`, because the parcel has been picked up. The TMS also keeps the reason in `courier_cancel_reason`.
8. **Bell alert.** Through the ERP's personal-notice bell. The TMS writes title and body in plain words, with no customer phone or address.
   - A bell that reached nobody was not rung (owner, 2026-12-24). When nobody has the right to get it, `sent` and `alreadySent` are both false and the `dedupeKey` is not used up, because the TMS rings again later.
9. **Postage DOs confirmed.** Called when the courier has accepted the orders. DRAFT to LOADED, which staff see as Confirmed, and stock is deducted, as for a lorry DO (D3).
   - The DO must have `courier_tracking_no`; the TMS saves it before it calls. Without one the DO is refused with `wrong_status` (D17).
   - No customer email here.
   - Goods can be gone since the draft was made, for example taken by another DO. Then that DO is refused and the TMS cancels its courier order and the DO. Two calls at the same time for the same goods: one is refused.
   - `cannotShip` of endpoint 1 gives the same answer without changing anything, but leaves out the check for a courier tracking number, because a draft has none yet. The TMS reads it just before it asks the courier, so a refusal here is rare.

The ERP refuses staff edits and cancels on a postage DO while `courier_order_ref` is set (D17). Endpoints 5, 6, 7 and 9 still work on it.

The ERP also refuses every status change by staff on a postage DO, the Operations lead's revert included (D17). Only endpoints 5, 6, 7 and 9 move it. The one exception: staff may cancel a draft whose `courier_order_ref` is empty.

| `kind` | Who gets it | `doId` |
| --- | --- | --- |
| `COURIER_PROBLEM` | users whose position has `scm.do.problems`, as the ERP's delivery-problem alert picks them | required |
| `UNKNOWN_STATUS_CODE` | IT: the people who get the ERP's background-job failure notices | required |
| `CREATE_FAILED` | IT, as above. System failures only; data problems show on the screen and alert no one (requirements section 9). | optional |

The ERP also rings IT by itself, without a call to endpoint 8, when it answers 401 or 400 (D15; owner, 2026-12-30):

- To the same people as `CREATE_FAILED`, with the reason and, for a 400, the endpoint in the text. Never the key, an id, a document number or anything else from the request.
- At most once a day (Malaysia time) for a 401, whatever the endpoint and company, and once a day for each endpoint for a 400.
- The answer to the TMS stays the same, also when the bell fails.

## Not in this contract

- The user-facing `/api/tms/*` endpoints the ERP frontend calls. Each endpoint task adds its own spec file next to this one.
- Convert to postage, the Postage Planning lists, release of held stock and the Connect callback stay ERP endpoints for ERP screens (D15).
