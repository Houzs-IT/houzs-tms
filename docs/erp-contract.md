# Contract: the ERP's internal endpoints for the TMS

The eight endpoints of D15, which the ERP builds and the TMS calls. Draft, 2026-12-21. Where this file and `docs/decisions.md` disagree, the decision record wins and this file is fixed.

The ERP builds each endpoint in its own PR (tasks `erp-ep1` to `erp-ep8`). The TMS builds one client for all eight. Both sides test against the request and response examples below.

## Rules for every endpoint

### Reaching the ERP

- Base path `/internal/tms`, on the ERP Worker, through the Cloudflare service binding only (D12). The ERP does not serve these paths to the public internet.
- The ERP mounts these routes before its user sign-in middleware, like its existing `/api/sync/*-mirror` routes, and checks the token itself.

### Headers

| Header | On | Value |
| --- | --- | --- |
| `Authorization` | every call | `Bearer <TMS_SERVICE_TOKEN>`. The ERP compares it in constant time. |
| `X-Company-Id` | every call | the company, as a decimal string of `companies.id`. Every read and write is limited to it. |
| `X-Acting-User` | every call | who acted: the `sub` of the user's session pass, or `system:webhook`, or `system:cron`. The ERP records it with "done by TMS" (D12). |
| `Idempotency-Key` | endpoint 4 only | a UUID made by the TMS per create request, reused on every retry of it. |
| `Content-Type` | calls with a body | `application/json` |

### Values

- Money: integer sen (100 sen = RM 1). Field names end in `Sen`.
- Times: ISO 8601 in UTC with `Z`, for example `2026-12-21T08:30:00.000Z`.
- IDs: a DO is its `id` (UUID string). An SO is its document number (`doc_no`, a string), because the ERP's SO key is that number. A warehouse is its `id` (UUID string). An SO line is its `id` (UUID string).
- JSON field names are camelCase.

### Errors

The ERP's usual flat shape: `{ "error": "<snake_case_code>", "message": "<plain words>" }`, plus extra fields where listed.

| HTTP | `error` | When | The TMS |
| --- | --- | --- | --- |
| 400 | `invalid_body` | the body or query does not match this contract | does not retry; alerts IT |
| 401 | `bad_service_token` | token missing or wrong | does not retry; alerts IT |
| 404 | `not_found_in_company` | the DO, SO or warehouse does not exist in `X-Company-Id` | does not retry |
| 409 | `not_postage` | the DO's `delivery_type` is not `POSTAGE` | does not retry |
| 409 | `wrong_status` | the DO is in a status this move cannot start from; adds `"status": "<current>"` | does not retry |
| 409 | `idempotency_conflict` | the same `Idempotency-Key` with a different body, or still in progress | retries after the first finishes |
| 5xx | any | ERP fault or busy | retries with the same request and key, backing off |

### Safe to repeat

- Endpoints 5, 6 and 7 are safe by their status: asking for a move that is already done answers 200 with `"alreadyDone": true` and changes nothing. The webhook and the hourly check can both send the same move.
- Endpoint 4 is safe by its `Idempotency-Key`: a repeat gets the first answer back, with header `Idempotent-Replay: true`. The ERP's existing idempotency middleware does this.
- Endpoint 8 is safe by its `dedupeKey`.

## 1. Postage DO lines

`GET /internal/tms/delivery-orders/lines?ids=<doId>,<doId>,...`

Up to 100 DO ids, the most SPX takes in one batch.

Response 200:

```json
{
  "deliveryOrders": [
    {
      "doId": "6f1c2a3e-0000-4000-8000-000000000001",
      "doNumber": "DO-2612-0042",
      "soNumber": "SO-2612-0107",
      "status": "DRAFT",
      "warehouseId": "8a2b4c6d-0000-4000-8000-000000000003",
      "lines": [
        {
          "lineId": "1b2c3d4e-0000-4000-8000-000000000010",
          "itemCode": "ACC-PILLOW-01",
          "description": "Pillow",
          "qty": 2,
          "uom": "UNIT",
          "unitPriceSen": 5900
        }
      ]
    }
  ]
}
```

- An id that is not a postage DO of this company is left out; the TMS treats a missing id as `not_found_in_company`.
- The TMS uses the lines for the courier's item list and the declared value.

## 2. An SO's postage DOs

`GET /internal/tms/sales-orders/{soNumber}/postage-delivery-orders`

`soNumber` is URL-encoded.

Response 200:

```json
{
  "soNumber": "SO-2612-0107",
  "customerName": "Tan Mei Ling",
  "deliveryOrders": [
    {
      "doId": "6f1c2a3e-0000-4000-8000-000000000001",
      "doNumber": "DO-2612-0042",
      "status": "IN_TRANSIT",
      "dispatchedAt": "2026-12-22T03:15:00.000Z",
      "deliveredAt": null
    }
  ]
}
```

- For the public tracking page (D21). D15 lists the customer name; what the public page shows of it is the TMS's choice under D21. The ERP sends no prices here.
- Postage DOs only, newest first, cancelled ones included. Whether lorry DOs join this list is the open question on spx-16 in the decision record; adding them later is a new field, not a change.

## 3. Warehouses

`GET /internal/tms/warehouses`

Response 200:

```json
{
  "warehouses": [
    { "id": "8a2b4c6d-0000-4000-8000-000000000003", "code": "PG", "name": "Penang", "isActive": true }
  ]
}
```

- The company's warehouses from `scm.warehouses`, active and inactive, for the courier settings screen.

## 4. Create draft postage DOs

`POST /internal/tms/delivery-orders/postage-drafts`, with `Idempotency-Key`.

Request:

```json
{
  "parcels": [
    {
      "warehouseId": "8a2b4c6d-0000-4000-8000-000000000003",
      "lines": [ { "soItemId": "4d5e6f70-0000-4000-8000-000000000020", "qty": 2 } ]
    }
  ]
}
```

Response 201:

```json
{
  "parcels": [
    { "index": 0, "doId": "6f1c2a3e-0000-4000-8000-000000000001", "doNumber": "DO-2612-0042" }
  ]
}
```

- One DRAFT DO per parcel, with `delivery_type` `POSTAGE`. Customer, address and phone come from the SO, as Convert to postage left them. `index` is the parcel's place in the request.
- One request, one transaction: every parcel is made, or none. The TMS checks the parcels before it calls, so a refusal is rare and the person fixes it and presses Create again.
- No stock moves, as the ERP's existing `asDraft` path already does. The ERP has no DO-level reservation; the SO line keeps whatever batch claim it had until the DO ships.
- Extra errors: 409 `over_remaining` (more than the SO line has left to deliver, with `"soItemId"`), 404 `not_found_in_company` (an SO line or warehouse).

## 5. Postage picked up

`POST /internal/tms/delivery-orders/{doId}/picked-up`

Request:

```json
{ "pickedUpAt": "2026-12-22T03:15:00.000Z" }
```

Response 200:

```json
{ "doId": "6f1c2a3e-0000-4000-8000-000000000001", "status": "IN_TRANSIT", "dispatchedAt": "2026-12-22T03:15:00.000Z", "alreadyDone": false }
```

- Sent when the courier reports pickup (SPX 2001). The ERP moves DRAFT to IN_TRANSIT, deducts stock from the DO's warehouse through its existing ship path, and sets `dispatched_at` to `pickedUpAt`.
- The parcel has already left the building, so the ERP does not refuse for short stock: it records the deduction, as its `confirmShortStock` path does today.
- From IN_TRANSIT or DELIVERED: `alreadyDone: true`, nothing changes. From CANCELLED: 409 `wrong_status`.

## 6. Postage delivered

`POST /internal/tms/delivery-orders/{doId}/delivered`

Request:

```json
{ "deliveredAt": "2026-12-24T06:40:00.000Z" }
```

Response 200:

```json
{ "doId": "6f1c2a3e-0000-4000-8000-000000000001", "status": "DELIVERED", "deliveredAt": "2026-12-24T06:40:00.000Z", "soDelivered": true, "alreadyDone": false }
```

- Sent when the courier reports delivery (SPX 4001). The ERP moves IN_TRANSIT to DELIVERED, sets `delivered_at`, and runs its SO check: `soDelivered` is true when this made the SO Delivered.
- If the pickup event was missed and the DO is still DRAFT, the ERP does endpoint 5's work first, with `dispatched_at` = `deliveredAt`. Status only moves forward (D5).
- No proof-of-delivery photo or signature comes from the courier, so the ERP's "Delivery Completed" WhatsApp does not fire (D18).
- From DELIVERED: `alreadyDone: true`. From CANCELLED: 409 `wrong_status`.

## 7. Cancel postage DO

`POST /internal/tms/delivery-orders/{doId}/cancel`

Request:

```json
{ "reason": "Customer changed the address" }
```

Response 200:

```json
{ "doId": "6f1c2a3e-0000-4000-8000-000000000001", "status": "CANCELLED", "alreadyDone": false }
```

- Sent after the courier order is cancelled, or when the TMS gives up on a draft that never got a courier order. DRAFT to CANCELLED, no stock movement (D3).
- From CANCELLED: `alreadyDone: true`. From any other status: 409 `wrong_status`, because the parcel has been picked up.
- The reason is the ERP's record; the TMS keeps its own copy in `courier_cancel_reason`.

## 8. Bell alert

`POST /internal/tms/alerts`

Request:

```json
{
  "kind": "COURIER_PROBLEM",
  "doId": "6f1c2a3e-0000-4000-8000-000000000001",
  "title": "Parcel DO-2612-0042: delivery failed",
  "body": "SPX code 5001. Customer not at home.",
  "dedupeKey": "COURIER_PROBLEM:6f1c2a3e-0000-4000-8000-000000000001:5001"
}
```

Response 200:

```json
{ "sent": true, "alreadySent": false }
```

| `kind` | Who gets it | `doId` |
| --- | --- | --- |
| `COURIER_PROBLEM` | users whose position has `scm.do.problems`, as the ERP's delivery-problem alert picks them | required |
| `UNKNOWN_STATUS_CODE` | IT: the people who get the ERP's background-job failure notices | required |
| `CREATE_FAILED` | IT, as above. Only system failures; data problems show on the screen and alert no one (requirements section 9). | optional |

- The ERP posts it through its existing personal-notice bell. A repeat `dedupeKey` answers `alreadySent: true` and sends nothing.
- The TMS writes `title` and `body` in plain words, with no customer phone or address.

## Not in this contract

- The user-facing `/api/tms/*` endpoints the ERP frontend calls. They are written with each endpoint task.
- Convert to postage, the Postage Planning lists, release of held stock and the Connect callback stay ERP endpoints for ERP screens (D15).
