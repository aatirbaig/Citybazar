import { INestApplication } from '@nestjs/common';
import { startApp, buildWorld, World, ok, receive, futureDate, ownerQuery } from './helpers';

let app: INestApplication;
let w: World;
const as = (k: keyof World['tokens']) => w.api.as(w.tokens[k]);

beforeAll(async () => {
  app = await startApp();
  w = await buildWorld(app, 'trf');
  // Synthetic stock: 30 boxes expiring later on rack A, 20 boxes expiring sooner in FZ-02 (FEFO must pick these first)
  await receive(w, w.wh, [
    { productId: w.oil, uomCode: 'BOX', receivedQty: '30', rate: '1800', batchNo: 'OIL-LATE', expiryDate: futureDate(300), storageLocationId: w.rackA },
    { productId: w.oil, uomCode: 'BOX', receivedQty: '20', rate: '1800', batchNo: 'OIL-SOON', expiryDate: futureDate(60), storageLocationId: w.rackA },
  ]);
});
afterAll(async () => app.close());

async function totalUnits(productId: string) {
  const r = await ownerQuery(`SELECT status, sum(quantity) AS q FROM stock_balances WHERE product_id = $1 GROUP BY status`, [productId]);
  return Object.fromEntries(r.map((x) => [x.status, Number(x.q)])) as Record<string, number>;
}

describe('the 40 dispatched / 38 received scenario', () => {
  let id: string;
  let disc: any;

  it('request -> approve (not by requester) -> FEFO pick with reservation', async () => {
    const t = ok(await as('smmgr').post('/transfers', { fromLocationId: w.wh, toLocationId: w.sm, items: [{ productId: w.oil, uomCode: 'BOX', quantity: '40' }] }));
    id = t.id;
    expect(t.status).toBe('REQUESTED');
    expect(t.items[0].requested_qty_base).toBe('480.000');
    expect((await as('whstaff').post(`/transfers/${id}/approve`)).status).toBe(403);
    ok(await as('whmgr').post(`/transfers/${id}/approve`));
    const picked = ok(await as('whstaff').post(`/transfers/${id}/pick`));
    expect(picked.status).toBe('PICKED');
    // FEFO: all 240 pcs of the sooner batch first, then 240 from the later batch
    expect(picked.lines.map((l: any) => [l.batch_no, l.picked_qty_base])).toEqual([['OIL-SOON', '240.000'], ['OIL-LATE', '240.000']]);
    const bal = ok(await as('whmgr').get(`/inventory/balances?productId=${w.oil}&locationId=${w.wh}`), 200);
    expect(bal.reduce((s: number, b: any) => s + Number(b.reserved), 0)).toBe(480);
  });

  it('reserved stock cannot be sold from the warehouse counter while picked', async () => {
    const s = ok(await as('whmgr').post('/pos/shifts', { terminalId: w.termWH, openingCash: '0' }));
    const r = await as('whmgr').post('/pos/invoices', { clientTxnId: 'wh-counter-reserved-1', terminalId: w.termWH, shiftId: s.id, channel: 'WAREHOUSE_COUNTER',
      lines: [{ productId: w.oil, uomCode: 'BOX', quantity: '11' }], payments: [{ method: 'CASH', amount: '19800' }] });
    expect(r.status).toBe(409); // only 10 boxes unreserved
    expect(r.body.error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('dispatch moves loader-verified quantity into transit custody with vehicle, driver and trip manifest', async () => {
    const t = ok(await as('whmgr').get(`/transfers/${id}`), 200);
    const d = ok(await as('whstaff').post(`/transfers/${id}/dispatch`, {
      vehicleId: w.vehicle, driverId: w.driver, driverAckName: '[SYNTHETIC] Driver One', sealNo: 'SEAL-001', packageCount: 40,
      lines: t.lines.map((l: any) => ({ lineId: l.id, dispatchedQty: l.picked_qty_base })),
    }));
    expect(d.status).toBe('DISPATCHED');
    expect(d.dispatch).toMatchObject({ registration_no: 'MH08SY0001', driver_name: '[SYNTHETIC] Driver One', package_count: 40, dispatched_by: 'whstaff' });
    expect(d.dispatch.trip_no).toMatch(/^TRIP-/);
    const units = await totalUnits(w.oil);
    expect(units.IN_TRANSIT).toBe(480);
    expect(units.AVAILABLE).toBe(120);
  });

  it('the dispatcher cannot also receive', async () => {
    const r = await as('whstaff').post(`/transfers/${id}/receive`, { packageCount: 38, driverAckName: 'xx', lines: [{ lineId: id, receivedGoodQty: '1' }] });
    expect(r.status).toBe(403); // whstaff has no transfer.receive at the supermarket
  });

  it('receiving 38 boxes flags 2 missing boxes valued at verified cost, alerts the manager and opens an investigation', async () => {
    const t = ok(await as('receiver').get(`/transfers/${id}`), 200);
    // count: OIL-SOON 240 (20 boxes) arrived, OIL-LATE 216 (18 boxes) arrived => 38 boxes
    const lines = t.lines.map((l: any) => ({ lineId: l.id, receivedGoodQty: l.batch_no === 'OIL-SOON' ? '240' : '216', storageLocationId: w.smShelf }));
    const r = ok(await as('receiver').post(`/transfers/${id}/receive`, { packageCount: 38, sealIntact: true, driverAckName: '[SYNTHETIC] Driver One', lines }));
    expect(r.status).toBe('DISCREPANCY');
    expect(r.reconciliation).toMatchObject({ isMatched: false, totalShortageQty: '24.000', totalShortageValue: '3600.00' }); // 2 boxes x 12 pcs x 150/pc
    expect(r.newDiscrepancies).toHaveLength(1);
    disc = r.newDiscrepancies[0];
    expect(disc).toMatchObject({ kind: 'TRANSFER_SHORTAGE', quantity: '24.000', value: '3600.00' });

    const notes = ok(await as('smmgr').get('/notifications'), 200);
    const n = notes.find((x: any) => x.title.includes(r.transferNo));
    expect(n.severity).toBe('CRITICAL');
    expect(n.title).toContain('2 BOX');
    expect(n.body).toContain('Dispatched 40 BOX, received 38 BOX');
    const tasks = await ownerQuery(`SELECT title, status FROM tasks WHERE ref_id = $1`, [id]);
    expect(tasks[0].status).toBe('OPEN');
    expect(tasks[0].title).toContain('Investigate 2 BOX');

    const units = await totalUnits(w.oil);
    expect(units.IN_TRANSIT).toBe(24); // the missing boxes stay visible in transit, not silently lost
    const sm = ok(await as('smmgr').get(`/inventory/balances?productId=${w.oil}&locationId=${w.sm}`), 200);
    expect(sm.reduce((s: number, b: any) => s + Number(b.quantity), 0)).toBe(456);
  });

  it('cannot be closed while the discrepancy is open', async () => {
    const r = await as('smmgr').post(`/transfers/${id}/close`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('DISCREPANCY_OPEN');
  });

  it('people involved in the custody chain cannot resolve it; resolution needs a written explanation', async () => {
    const r1 = await as('receiver').post(`/discrepancies/${disc.id}/resolve`, { resolution: 'WRITTEN_OFF', notes: 'not found anywhere after search' });
    expect(r1.status).toBe(403);
    const r2 = await as('smmgr').post(`/discrepancies/${disc.id}/resolve`, { resolution: 'WRITTEN_OFF', notes: 'short' });
    expect(r2.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('manager resolves as recovered from transporter: stock moves to loss, journal posted, then transfer can close', async () => {
    const r = ok(await as('smmgr').post(`/discrepancies/${disc.id}/resolve`, {
      resolution: 'RECOVERED_FROM_RESPONSIBLE', notes: 'Transporter accepted liability for 2 boxes; amount to be deducted from freight bill',
      evidence: [{ type: 'CCTV_CLIP', ref: 'synthetic-clip-001', note: 'loading bay camera' }],
    }));
    expect(r.transferOpenDiscrepancies).toBe(0);
    const units = await totalUnits(w.oil);
    expect(units.IN_TRANSIT ?? 0).toBe(0);
    expect(units.LOST).toBe(24);
    const tasks = await ownerQuery(`SELECT status FROM tasks WHERE ref_id = $1`, [id]);
    expect(tasks.map((x) => x.status)).toEqual(['DONE']);
    const j = await ownerQuery(
      `SELECT a.code, jl.debit, jl.credit FROM journals j JOIN journal_lines jl ON jl.journal_id = j.id JOIN accounts a ON a.id = jl.account_id
        WHERE j.ref_id = $1 ORDER BY a.code`, [disc.id]);
    expect(j.map((x) => [x.code, x.debit, x.credit])).toEqual([['1200', '0.00', '3600.00'], ['1300', '3600.00', '0.00']]);
    const closed = ok(await as('smmgr').post(`/transfers/${id}/close`));
    expect(closed.status).toBe('CLOSED');
  });

  it('total stock is conserved across warehouse, store, transit and loss', async () => {
    const units = await totalUnits(w.oil);
    const total = Object.values(units).reduce((a, b) => a + b, 0);
    expect(total).toBe(600); // 50 boxes received
  });

  it('the full custody trail is in the ledger and audit log', async () => {
    const ledger = ok(await as('owner').get(`/inventory/ledger?productId=${w.oil}&limit=100`), 200);
    const types = new Set(ledger.map((l: any) => l.movement_type));
    expect([...types].sort()).toEqual(['DISCREPANCY_RESOLUTION', 'GRN_RECEIPT', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIPT']);
    expect(ledger.every((l: any) => l.user && l.ref_type)).toBe(true);
    const audit = await ownerQuery(`SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY id`, [id]);
    expect(audit.map((a) => a.action)).toEqual(['transfer.request', 'transfer.approve', 'transfer.pick', 'transfer.dispatch', 'transfer.receive', 'transfer.close']);
  });
});

describe('other transfer outcomes', () => {
  async function dispatched(qtyBoxes: string) {
    const t = ok(await as('smmgr').post('/transfers', { fromLocationId: w.wh, toLocationId: w.sm, items: [{ productId: w.oil, uomCode: 'BOX', quantity: qtyBoxes }] }));
    ok(await as('whmgr').post(`/transfers/${t.id}/approve`));
    const p = ok(await as('whstaff').post(`/transfers/${t.id}/pick`));
    ok(await as('whstaff').post(`/transfers/${t.id}/dispatch`, { vehicleId: w.vehicle, driverId: w.driver, driverAckName: 'drv', packageCount: Number(qtyBoxes), lines: p.lines.map((l: any) => ({ lineId: l.id, dispatchedQty: l.picked_qty_base })) }));
    return ok(await as('receiver').get(`/transfers/${t.id}`), 200);
  }

  it('a complete receipt reconciles automatically and can close', async () => {
    const t = await dispatched('1');
    const r = ok(await as('receiver').post(`/transfers/${t.id}/receive`, { packageCount: 1, driverAckName: 'drv', lines: t.lines.map((l: any) => ({ lineId: l.id, receivedGoodQty: l.dispatched_qty_base })) }));
    expect(r.status).toBe('RECEIVED');
    expect(r.reconciliation.isMatched).toBe(true);
    expect(ok(await as('smmgr').post(`/transfers/${t.id}/close`)).status).toBe('CLOSED');
  });

  it('damaged units are received into DAMAGED status and raise a damage discrepancy', async () => {
    const t = await dispatched('1');
    const r = ok(await as('receiver').post(`/transfers/${t.id}/receive`, { packageCount: 1, driverAckName: 'drv', lines: t.lines.map((l: any) => ({ lineId: l.id, receivedGoodQty: '10', receivedDamagedQty: '2' })) }));
    expect(r.newDiscrepancies.map((d: any) => d.kind)).toEqual(['TRANSFER_DAMAGE']);
    const damaged = await ownerQuery(`SELECT sum(quantity) AS q FROM stock_balances WHERE location_id = $1 AND status = 'DAMAGED'`, [w.sm]);
    expect(Number(damaged[0].q)).toBe(2);
  });

  it('requires every dispatched line to be counted at receipt', async () => {
    const t = await dispatched('1');
    const r = await as('receiver').post(`/transfers/${t.id}/receive`, { packageCount: 1, driverAckName: 'drv', lines: [] });
    expect(r.status).toBe(400);
  });

  it('cancelling a picked transfer releases its reservations', async () => {
    const t = ok(await as('smmgr').post('/transfers', { fromLocationId: w.wh, toLocationId: w.sm, items: [{ productId: w.oil, uomCode: 'BOX', quantity: '2' }] }));
    ok(await as('whmgr').post(`/transfers/${t.id}/approve`));
    ok(await as('whstaff').post(`/transfers/${t.id}/pick`));
    ok(await as('whmgr').post(`/transfers/${t.id}/cancel`, { reason: 'vehicle unavailable' }));
    const r = await ownerQuery(`SELECT sum(reserved) AS r FROM stock_balances WHERE location_id = $1`, [w.wh]);
    expect(Number(r[0].r)).toBe(0);
  });
});
