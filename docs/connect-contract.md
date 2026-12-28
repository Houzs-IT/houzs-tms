# Contract: Houzs Connect, for the TMS

The TMS sends its WhatsApps straight to Houzs Connect (D18). This file says what the TMS sends and what it needs back. Where it disagrees with `docs/decisions.md`, the decision record wins.

## The call

`POST {CONNECT_URL}/api/webhooks/erp`, the address the ERP uses too, with the TMS's own key in `x-connect-key`.

| Field | Holds |
| --- | --- |
| `requestId` | the id of the scan or of the tracking link. A retry sends the same one |
| `automation` | the name of the flow in Connect |
| `phone`, `name` | who gets it. The number starts with 60 and has digits only |
| `attributes` | the values for the template |

## The flow `Courier Parcel Packed`

One message to the courier's delivery man for each parcel that is packed. Attributes, none ever empty:

| Attribute | Example |
| --- | --- |
| `company_code` | `HOUZS` |
| `courier` | `SPX` |
| `sender_name` | the sender's name in the warehouse settings |
| `pickup_address` | the sender's address and postcode |
| `pickup_time` | `Wed 16 Dec, 09:00 - 12:00` |
| `tracking_no` | `SPXMY000000000001` |
| `order_no` | the SO number, or the DO number when there is no SO |

## The flow `Courier Tracking Link`

One message to the customer for each SO, after the courier collected its first parcel. Attributes, none ever empty:

| Attribute | Example |
| --- | --- |
| `company_code` | `HOUZS` |
| `customer_name` | the name on the DO |
| `courier` | `SPX` |
| `order_no` | `HC-SO-2612-107` |
| `tracking_link` | the whole address of the SO's tracking page |
| `sender_name` | the sender's name in the warehouse settings |

## What Connect must add

1. Accept the TMS's key, for the TMS's flows only.
2. Say what WhatsApp answered, in `sends`, one entry for each message:

```json
{ "ok": true, "sends": [{ "ok": true, "messageId": "wamid.x", "text": "the message as it was sent", "reason": null }] }
```

`ok` is true only when WhatsApp gave a message id, false when it refused (with the `reason`), and null when it did not answer.

3. Never send the same `requestId` twice. When it was sent already, answer the same `sends` again. A request that WhatsApp refused is tried again.
4. Fill each message from the `attributes` of its own request only, never from what is saved on the contact. Several requests for one number can arrive at the same moment, and each carries another tracking number.

Do not set `CONNECT_KEY` before all four are live. Without `sends` the TMS counts a message as not sent and tries again every 15 minutes, so the delivery man or the customer would get the same message many times.

## What the TMS does with the answer

- Sent means `ok` is true and there is a `messageId`: WhatsApp took the message. It does not say that the person got or read it.
- Everything else is not sent, also no answer within 5 seconds. The timer tries again every 15 minutes, until the courier collects the parcel or the parcel is cancelled.
