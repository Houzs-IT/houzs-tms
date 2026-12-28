import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { COMPANY_2990 } from '../test/auth/passes';
import { malaysiaDate } from '../src/courier/malaysia-time';
import { SpxStandIn, TEST_ACCOUNT } from '../test/courier/spx-stand-in';
import { addDraft, addManyDrafts, call, DO_1, DO_2, DO_3, type Erp, erpWith, MADE_AT, noAnswer, owner, resetTables } from './booking-helpers';

interface PrintedFile {
  courier: string;
  contentType: string;
  base64: string;
  doIds: string[];
}

interface Printed {
  files: PrintedFile[];
  notPrinted: { doId: string; doNumber: string | null; message: string; canPrintAnyway: boolean }[];
}

const NOT_AVAILABLE = 'Courier is not available yet, please contact IT.';
const CANCELLED = 'This parcel is cancelled, so it has no label.';
const SPX_KEYS = {
  SPX_BASE_URL: TEST_ACCOUNT.baseUrl,
  SPX_APP_ID: TEST_ACCOUNT.appId,
  SPX_APP_SECRET: TEST_ACCOUNT.appSecret,
  SPX_USER_ID: String(TEST_ACCOUNT.userId),
  SPX_USER_SECRET: TEST_ACCOUNT.userSecret,
};

const trackingNoOf = (n: number) => `TEST${String(n).padStart(12, '0')}`;

const booked = (n: number) => ({ status: 'LOADED', courier_code: 'FAKE', courier_order_ref: `DO-${String(n)}`, courier_tracking_no: trackingNoOf(n), courier_status: 'BOOKED' });

const fakeOrder = (n: number, ...statusCodes: string[]) => ({
  company_id: 1,
  order_ref: `DO-${String(n)}`,
  tracking_no: trackingNoOf(n),
  recipient_postcode: '50000',
  weight_g: 1500,
  billed_weight_g: 1500,
  history: owner.json(statusCodes.map((statusCode) => ({ statusCode, occurredAt: MADE_AT }))),
});

const addFakeOrders = (...orders: ReturnType<typeof fakeOrder>[]) => owner`INSERT INTO tms.fake_courier_orders ${owner(orders)}`;

const press = (doIds: string[], options: { companyId?: number; settings?: object; capabilities?: string[]; printAnyway?: boolean; erp?: Erp }) => {
  const { printAnyway = false, erp = erpWith({}), ...others } = options;
  return call('POST', '/parcels/labels', { erp, body: { doIds, printAnyway }, ...others });
};

async function print(doIds: string[], settings: object = {}): Promise<Printed> {
  const { status, json } = await press(doIds, { settings });
  expect(status).toBe(200);
  return json as unknown as Printed;
}

const textOf = (file: PrintedFile | undefined) => atob(file?.base64 ?? '');

const pagesOf = (file: PrintedFile) => textOf(file).match(/\/Type \/Page /g)?.length;

const printedTrackingNos = (file: PrintedFile | undefined) => [...textOf(file).matchAll(/\((TEST\d+)\) Tj/g)].map(([, trackingNo]) => trackingNo);

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/tms/parcels/labels', () => {
  it('gives one PDF with a page for each parcel, in the order asked', async () => {
    await addDraft(DO_1, booked(1));
    await addDraft(DO_2, booked(2));
    await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'), fakeOrder(2, 'PENDING_PICKUP'));
    const { files, notPrinted } = await print([DO_2, DO_1, DO_2]);
    expect(files).toMatchObject([{ courier: 'SPX', contentType: 'application/pdf', doIds: [DO_2, DO_1] }]);
    expect(textOf(files[0])).toMatch(/^%PDF-/);
    expect(printedTrackingNos(files[0])).toEqual([trackingNoOf(2), trackingNoOf(1)]);
    expect(notPrinted).toEqual([]);
  });

  it('prints the good ones and says why each of the others has no label', async () => {
    const [good, drafted, unconfirmed, cancelledDo, cancelledOrder, unknownToCourier] = await addManyDrafts(6, (n) => {
      if (n === 1) return { ...booked(1), status: 'DRAFT', courier_order_ref: null, courier_tracking_no: null, courier_status: null };
      if (n === 2) return { ...booked(2), status: 'DRAFT', courier_tracking_no: null, courier_status: null };
      if (n === 3) return { ...booked(3), status: 'CANCELLED' };
      return n === 4 ? { ...booked(4), courier_status: 'CANCELLED' } : booked(n);
    });
    await addDraft(DO_1, { ...booked(8), do_number: 'DO-8', delivery_type: 'LORRY' });
    await addDraft(DO_2, { ...booked(9), do_number: 'DO-9', company_id: COMPANY_2990.id });
    await addFakeOrders(fakeOrder(0, 'PENDING_PICKUP'), fakeOrder(3, 'PENDING_PICKUP'), fakeOrder(4, 'CANCELLED'));
    const asked = [good, drafted, unconfirmed, cancelledDo, cancelledOrder, unknownToCourier].flatMap((id) => (id === undefined ? [] : [id]));
    const { files, notPrinted } = await print([...asked, DO_1, DO_2, DO_3]);
    expect(files.map(({ doIds }) => doIds)).toEqual([[good]]);
    expect(notPrinted).toEqual([
      { doId: drafted, doNumber: 'DO-1', message: 'This parcel has no tracking number yet. Book it with the courier first.', canPrintAnyway: false },
      { doId: unconfirmed, doNumber: 'DO-2', message: 'The courier has not confirmed this order yet. Please try again in a few minutes.', canPrintAnyway: false },
      { doId: cancelledDo, doNumber: 'DO-3', message: CANCELLED, canPrintAnyway: false },
      { doId: cancelledOrder, doNumber: 'DO-4', message: CANCELLED, canPrintAnyway: false },
      { doId: unknownToCourier, doNumber: 'DO-5', message: 'The courier has no parcel with this tracking number.', canPrintAnyway: false },
      ...[DO_1, DO_2, DO_3].map((doId) => ({ doId, doNumber: null, message: 'This delivery order was not found.', canPrintAnyway: false })),
    ]);
  });

  it('answers without a file when no parcel has a label', async () => {
    await addDraft(DO_1, {});
    expect(await print([DO_1])).toMatchObject({ files: [], notPrinted: [{ doId: DO_1 }] });
  });

  describe('for a parcel the courier has but the ERP has not confirmed', () => {
    beforeEach(async () => {
      await addDraft(DO_1, booked(1));
      await addDraft(DO_2, { ...booked(2), status: 'DRAFT' });
      await addDraft(DO_3, { ...booked(3), status: 'DRAFT', courier_status: 'CANCELLED' });
      await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'), fakeOrder(2, 'PENDING_PICKUP'), fakeOrder(3, 'PENDING_PICKUP'));
    });

    it('tells staff how things stand and lets them choose, and prints the others', async () => {
      const { files, notPrinted } = await print([DO_1, DO_2]);
      expect(files.map(({ doIds }) => doIds)).toEqual([[DO_1]]);
      const message = 'SPX has this order, but the ERP is not updated yet. If the ERP says the goods are gone, this parcel will be cancelled.';
      expect(notPrinted).toEqual([{ doId: DO_2, doNumber: 'DO-2', message, canPrintAnyway: true }]);
    });

    it('prints it when staff choose to, but never a cancelled one', async () => {
      const { json } = await press([DO_2, DO_3], { printAnyway: true });
      expect(json).toMatchObject({ files: [{ doIds: [DO_2] }], notPrinted: [{ doId: DO_3, message: CANCELLED, canPrintAnyway: false }] });
    });
  });

  describe('for a parcel that staff asked to cancel', () => {
    const askedToCancel = { courier_cancelled_by: 42, courier_cancel_reason: 'The customer changed the address.' };
    const message = 'Staff asked to cancel this parcel, but SPX has not confirmed it yet. If SPX does, this parcel will be cancelled.';

    beforeEach(async () => {
      await addDraft(DO_1, booked(1));
      await addDraft(DO_2, { ...booked(2), ...askedToCancel });
      await addDraft(DO_3, { ...booked(3), ...askedToCancel, status: 'DRAFT' });
      await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'), fakeOrder(2, 'PENDING_PICKUP'), fakeOrder(3, 'PENDING_PICKUP'));
    });

    it('tells staff that the courier has not answered and lets them choose, and prints the others', async () => {
      const { files, notPrinted } = await print([DO_1, DO_2, DO_3]);
      expect(files.map(({ doIds }) => doIds)).toEqual([[DO_1]]);
      expect(notPrinted).toEqual([
        { doId: DO_2, doNumber: 'DO-2', message, canPrintAnyway: true },
        { doId: DO_3, doNumber: 'DO-3', message, canPrintAnyway: true },
      ]);
    });

    it('prints it when staff choose to', async () => {
      const { json } = await press([DO_2, DO_3], { printAnyway: true });
      expect(json).toMatchObject({ files: [{ doIds: [DO_2, DO_3] }], notPrinted: [] });
    });
  });

  it('splits 31 parcels into two files, because one holds 30', async () => {
    const doIds = await addManyDrafts(31, booked);
    await addFakeOrders(...doIds.map((_doId, n) => fakeOrder(n, 'PENDING_PICKUP')));
    const { files, notPrinted } = await print(doIds);
    expect(files.map(pagesOf)).toEqual([30, 1]);
    expect(files.flatMap((file) => file.doIds)).toEqual(doIds);
    expect(notPrinted).toEqual([]);
  });

  describe('with parcels of several couriers', () => {
    beforeEach(async () => {
      await addDraft(DO_1, booked(1));
      await addDraft(DO_2, { ...booked(2), courier_code: 'SPX', courier_tracking_no: 'SPXMY000000000002' });
      await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'));
    });

    it('asks each parcel its own courier and gives a file for each', async () => {
      const spx = new SpxStandIn();
      const { baseUrl } = TEST_ACCOUNT;
      spx.replies.set('batch_get_shipping_label', () => Response.json({ ret_code: 0, message: 'success', data: { awb_link: `${baseUrl}/label`, fail_list: [] } }));
      vi.stubGlobal('fetch', spx.fetch);
      const { files, notPrinted } = await print([DO_1, DO_2], SPX_KEYS);
      expect(files.map(({ courier, doIds }) => [courier, doIds])).toEqual([
        ['SPX', [DO_1]],
        ['SPX', [DO_2]],
      ]);
      expect(textOf(files[1])).toBe('%PDF-1.4 stand-in label');
      expect(spx.requests).toMatchObject([{ action: 'batch_get_shipping_label', body: { tracking_no_list: ['SPXMY000000000002'] } }]);
      expect(notPrinted).toEqual([]);
    });

    it('still prints the others when one courier does not answer, and logs it for IT', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.stubGlobal('fetch', () => Promise.reject(new Error('connection lost')));
      const { files, notPrinted } = await print([DO_1, DO_2], SPX_KEYS);
      expect(files.map(({ doIds }) => doIds)).toEqual([[DO_1]]);
      expect(notPrinted).toEqual([{ doId: DO_2, doNumber: 'DO-2', message: 'SPX did not answer in time or could not be reached.', canPrintAnyway: false }]);
      expect(log).toHaveBeenCalledWith({ event: 'labels-failed', courier: 'SPX', rawCode: null, reason: 'SPX did not answer in time or could not be reached.', doIds: [DO_2] });
    });

    it('rings IT for a system failure with one key a day, and still answers when the bell does not ring', async () => {
      vi.stubGlobal('fetch', () => Promise.reject(new Error('connection lost')));
      const erp = erpWith({});
      await press([DO_1, DO_2], { settings: SPX_KEYS, erp });
      expect(erp.alerts()).toEqual([
        {
          kind: 'CREATE_FAILED',
          title: 'SPX labels cannot be printed',
          body: 'Staff cannot print SPX labels. SPX did not answer in time or could not be reached.',
          dedupeKey: `LABELS_FAILED:1:SPX:${malaysiaDate(new Date())}`,
        },
      ]);
      expect((await press([DO_1, DO_2], { settings: SPX_KEYS, erp: erpWith({ alert: noAnswer }) })).status).toBe(200);
      expect((await press([DO_1, DO_2], { settings: { ...SPX_KEYS, HOUZS_ERP: undefined } })).status).toBe(200);
    });

    it('does not ring IT for a parcel that staff can sort out', async () => {
      const spx = new SpxStandIn();
      spx.replies.set('batch_get_shipping_label', () => Response.json({ ret_code: 0, data: { awb_link: '', fail_list: [{ ret_code: 13251, tracking_no: 'SPXMY000000000002' }] } }));
      vi.stubGlobal('fetch', spx.fetch);
      const erp = erpWith({});
      const { json } = await press([DO_2], { settings: SPX_KEYS, erp });
      expect(json).toMatchObject({ files: [], notPrinted: [{ doId: DO_2, message: 'SPX has no parcel with this number.' }] });
      expect(erp.alerts()).toEqual([]);
    });

    it('still prints the others when one courier is not set up', async () => {
      const { files, notPrinted } = await print([DO_1, DO_2]);
      expect(files.map(({ doIds }) => doIds)).toEqual([[DO_1]]);
      expect(notPrinted).toEqual([{ doId: DO_2, doNumber: 'DO-2', message: NOT_AVAILABLE, canPrintAnyway: false }]);
    });
  });

  it('needs Courier view only, and neither the ERP nor a courier that takes new orders', async () => {
    await addDraft(DO_1, booked(1));
    await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'));
    const settings = { ACTIVE_COURIERS: {}, HOUZS_ERP: undefined, TMS_SERVICE_TOKEN: undefined };
    const { status, json } = await press([DO_1], { settings, capabilities: ['scm.do.courier_view'] });
    expect(status).toBe(200);
    expect(json).toMatchObject({ files: [{ doIds: [DO_1] }] });
    expect((await press([DO_1], { capabilities: [] })).status).toBe(403);
  });

  it('answers what the contract says', async () => {
    await addDraft(DO_1, booked(1));
    await addFakeOrders(fakeOrder(1, 'PENDING_PICKUP'));
    const { files, notPrinted } = await print([DO_1, DO_3]);
    const { PrintLabelsResult } = spec.components.schemas;
    const { files: fileList, notPrinted: refusedList } = PrintLabelsResult.properties;
    expect(PrintLabelsResult.required).toEqual(['files', 'notPrinted']);
    expect(Object.keys(files[0] ?? {}).toSorted()).toEqual(fileList.items.required.toSorted());
    expect(Object.keys(notPrinted[0] ?? {}).toSorted()).toEqual(refusedList.items.required.toSorted());
    const { example } = spec.paths['/parcels/labels'].post.requestBody.content['application/json'];
    expect((await call('POST', '/parcels/labels', { erp: erpWith({}), body: example })).status).toBe(200);
  });
});
