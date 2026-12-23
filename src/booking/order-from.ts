import type { CourierLimits, CourierOrder, ParcelItem, PickupSlot } from '../courier/courier';
import { parcelProblems } from '../courier/parcel-problems';
import type { CourierSettingsRow } from '../db/courier-settings';
import type { DeliveryOrderRow } from '../db/courier-orders';

const NO_SENDER = 'has no sender details. Fill them in on the courier settings page.';

const contactOf = (settings: CourierSettingsRow) => ({
  name: settings.senderName,
  phone: settings.senderPhone,
  address: settings.senderAddress,
  postcode: settings.senderPostcode,
});

const filled = (parts: (string | null)[]) => parts.map((part) => part?.trim() ?? '').filter((part) => part !== '');

/** The courier order for a DO, or everything wrong with it in words for staff. The order ref is the DO number (D24). */
export function orderFrom(
  row: DeliveryOrderRow,
  { items, settings, pickupSlot, limits }: { items: ParcelItem[]; settings: Map<string, CourierSettingsRow>; pickupSlot: PickupSlot; limits: CourierLimits },
): { order: CourierOrder } | { problem: string } {
  const { weightG, lengthMm, widthMm, heightMm, declaredValueSen, returnWarehouseId, warehouseId } = row;
  if (weightG === null || declaredValueSen === null || returnWarehouseId === null) return { problem: 'Fill in the weight, declared value and return warehouse.' };
  const sender = warehouseId === null ? undefined : settings.get(warehouseId);
  const returnTo = settings.get(returnWarehouseId);
  if (sender === undefined) return { problem: `The sending warehouse ${NO_SENDER}` };
  if (returnTo === undefined) return { problem: `The return warehouse ${NO_SENDER}` };
  const order = {
    orderRef: row.doNumber,
    sender: contactOf(sender),
    recipient: {
      name: row.customerName.trim(),
      phone: row.phone?.trim() ?? '',
      address: filled([row.address1, row.address2, row.city, row.state]).join(', '),
      postcode: row.postcode?.trim() ?? '',
    },
    returnTo: contactOf(returnTo),
    weightG,
    lengthMm,
    widthMm,
    heightMm,
    declaredValueSen,
    items,
    pickupSlot,
  };
  const problems = parcelProblems(order, limits);
  return problems.length === 0 ? { order } : { problem: problems.join(' ') };
}
