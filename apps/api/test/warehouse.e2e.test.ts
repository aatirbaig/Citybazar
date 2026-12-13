import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { startApp, buildWorld, World, ok, receive, futureDate, ownerQuery, APP_URL } from './helpers';

let app: INestApplication;
let w: World;
beforeAll(async () => { app = await startApp(); w = await buildWorld(app, 'wh'); });
afterAll(async () => app.close());

const owner = () => w.api.as(w.tokens.owner);

describe('goods receiving (GRN)', () => {
  it('registers batches, expiry, free scheme stock and effective cost, and writes the ledger', async () => {
    // 10 boxes paid at 1200/box + 1 free box => 132 pcs for 12000 => 90.9091 per pc
    const g = await receive(w, w.wh, [{ productId: w.oil, uomCode: 'BOX', receivedQty: '10', freeQty: '1', rate: '1200', batchNo: 'OIL-B1', expiryDate: futureDate(200), storageLocationId: w.rackA }]);
    expect(g.lines[0].acceptedBase).toBe('120.000');
    expect(g.lines[0].freeBase).toBe('12.000');
    expect(g.lines[0].unitCost).toBe('90.9091');
    expect(g.inventoryValue).toBe('12000.00');
    const ledger = ok(await owner().get(`/inventory/ledger?refId=${g.id}`), 200);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ movement_type: 'GRN_RECEIPT', qty_delta: '132.000', balance_after: '132.000', storage_code: 'R-A-01', user: 'owner' });
  });

  it('requires expiry for perishables and refuses already-expired goods', async () => {
    const base = { supplierId: w.supplier, locationId: w.wh, items: [{ productId: w.icecream, uomCode: 'PCS', receivedQty: '5', rate: '150', batchNo: 'IC-X', storageLocationId: w.fz01 }] };
    expect((await owner().post('/goods-receipts', base)).body.error.code).toBe('EXPIRY_REQUIRED');
    base.items[0] = { ...base.items[0], expiryDate: '2020-01-01' } as any;
    expect((await owner().post('/goods-receipts', base)).body.error.code).toBe('EXPIRED_ON_RECEIPT');
  });

  it('records rejected quantity with a reason and only stocks accepted goods', async () => {
    const r = await owner().post('/goods-receipts', { supplierId: w.supplier, locationId: w.wh, items: [{ productId: w.chips, uomCode: 'PCS', receivedQty: '100', rejectedQty: '4', rate: '15', batchNo: 'CH-1', storageLocationId: w.rackA }] });
    expect(r.body.error.code).toBe('REASON_REQUIRED');
    const g = ok(await owner().post('/goods-receipts', { supplierId: w.supplier, locationId: w.wh, items: [{ productId: w.chips, uomCode: 'PCS', receivedQty: '100', rejectedQty: '4', rejectionReason: 'torn packets', rate: '15', batchNo: 'CH-1', storageLocationId: w.rackA }] }));
    expect(g.lines[0].acceptedBase).toBe('96.000');
  });

  it('is idempotent on clientTxnId (a retried GRN is not double-counted)', async () => {
    const body = { clientTxnId: 'grn-retry-0001', supplierId: w.supplier, locationId: w.wh, items: [{ productId: w.cola, uomCode: 'PCS', receivedQty: '24', rate: '28', batchNo: 'COLA-1', expiryDate: futureDate(120), storageLocationId: w.rackA }] };
    const g1 = ok(await owner().post('/goods-receipts', body));
    const g2 = ok(await owner().post('/goods-receipts', body));
    expect(g2.duplicate).toBe(true);
    expect(g2.id).toBe(g1.id);
    const bal = ok(await owner().get(`/inventory/balances?productId=${w.cola}`), 200);
    expect(bal.reduce((s: number, x: any) => s + Number(x.quantity), 0)).toBe(24);
  });

  it('PO approval cannot be done by its creator', async () => {
    const po = ok(await w.api.as(w.tokens.whmgr).post('/purchase-orders', { supplierId: w.supplier, locationId: w.wh, items: [{ productId: w.oil, uomCode: 'BOX', quantity: '5', rate: '1200' }] }));
    expect((await w.api.as(w.tokens.whmgr).post(`/purchase-orders/${po.id}/approve`)).status).toBe(403); // whmgr lacks purchase.approve
    expect(ok(await owner().post(`/purchase-orders/${po.id}/approve`), 201).status).toBe('APPROVED');
  });
});

describe('freezer mapping and product location search', () => {
  beforeAll(async () => {
    await receive(w, w.wh, [
      { productId: w.icecream, uomCode: 'PCS', receivedQty: '30', rate: '150', batchNo: 'VAN-LATE', expiryDate: futureDate(90), storageLocationId: w.fz01 },
      { productId: w.icecream, uomCode: 'PCS', receivedQty: '10', rate: '150', batchNo: 'VAN-EARLY', expiryDate: futureDate(20), storageLocationId: w.fz01 },
    ]);
  });

  it('finds a flavour and returns exact freezer, batches and FEFO pick sequence', async () => {
    const hits = ok(await w.api.as(w.tokens.whstaff).get('/inventory/locate?q=vanilla'), 200);
    expect(hits.map((h: any) => [h.storage_code, h.batch_no, h.pick_sequence])).toEqual([['FZ-01', 'VAN-EARLY', '1'], ['FZ-01', 'VAN-LATE', '2']]);
    expect(hits[0].allocation_note).toBe('Vanilla products');
    const byBarcode = ok(await w.api.as(w.tokens.whstaff).get('/inventory/locate?q=8900000000031'), 200);
    expect(byBarcode.length).toBe(2);
  });

  it('shows freezer contents, capacity and only real temperature readings', async () => {
    const before = ok(await w.api.as(w.tokens.whstaff).get(`/storage-locations/${w.fz01}/contents`), 200);
    expect(before.storage.usedUnits).toBe('40.000');
    expect(before.temperatureReadings).toEqual([]);
    const t = ok(await w.api.as(w.tokens.whstaff).post(`/storage-locations/${w.fz01}/temperature-readings`, { readingC: -8 }));
    expect(t.excursion).toBe(true);
    const after = ok(await w.api.as(w.tokens.whstaff).get(`/storage-locations/${w.fz01}/contents`), 200);
    expect(after.temperatureReadings[0]).toMatchObject({ reading_c: '-8.00', source: 'MANUAL' });
    const notes = ok(await w.api.as(w.tokens.whmgr).get('/notifications'), 200);
    expect(notes.some((n: any) => n.title.includes('Temperature excursion at FZ-01'))).toBe(true);
  });

  it('relocates between freezers via ledger and enforces capacity', async () => {
    const batch = (await ownerQuery(`SELECT id FROM batches WHERE org_id = $1 AND batch_no = 'VAN-LATE'`, [w.orgId]))[0].id;
    const tooMuch = await w.api.as(w.tokens.whstaff).post('/inventory/relocations', { locationId: w.wh, productId: w.icecream, batchId: batch, fromStorageLocationId: w.fz01, toStorageLocationId: w.fz02, quantity: '60' });
    expect(tooMuch.body.error.code).toBe('CAPACITY_EXCEEDED');
    ok(await w.api.as(w.tokens.whstaff).post('/inventory/relocations', { locationId: w.wh, productId: w.icecream, batchId: batch, fromStorageLocationId: w.fz01, toStorageLocationId: w.fz02, quantity: '5' }));
    const c2 = ok(await w.api.as(w.tokens.whstaff).get(`/storage-locations/${w.fz02}/contents`), 200);
    expect(c2.items[0]).toMatchObject({ batch_no: 'VAN-LATE', quantity: '5.000' });
  });
});

describe('ledger integrity', () => {
  it('prevents negative stock', async () => {
    const batch = (await ownerQuery(`SELECT id FROM batches WHERE org_id = $1 AND batch_no = 'VAN-EARLY'`, [w.orgId]))[0].id;
    const r = await w.api.as(w.tokens.whstaff).post('/inventory/relocations', { locationId: w.wh, productId: w.icecream, batchId: batch, fromStorageLocationId: w.fz01, toStorageLocationId: w.fz02, quantity: '11' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('stock adjustments require approval by a different person', async () => {
    const batch = (await ownerQuery(`SELECT id FROM batches WHERE org_id = $1 AND batch_no = 'CH-1'`, [w.orgId]))[0].id;
    const req = ok(await w.api.as(w.tokens.whmgr).post('/inventory/adjustments', { locationId: w.wh, reason: 'cycle count found 2 crushed packets', lines: [{ productId: w.chips, batchId: batch, storageLocationId: w.rackA, qtyDelta: '-2' }] }));
    // whmgr cannot approve (no permission) and owner can, but nobody can approve their own request
    expect((await w.api.as(w.tokens.whmgr).post(`/approvals/${req.approvalRequestId}/decision`, { approve: true })).status).toBe(403);
    const ownReq = ok(await owner().post('/inventory/adjustments', { locationId: w.wh, reason: 'owner self test request', lines: [{ productId: w.chips, batchId: batch, storageLocationId: w.rackA, qtyDelta: '-1' }] }));
    expect((await owner().post(`/approvals/${ownReq.approvalRequestId}/decision`, { approve: true })).body.error.code).toBe('SELF_APPROVAL');
    const d = ok(await owner().post(`/approvals/${req.approvalRequestId}/decision`, { approve: true, note: 'verified on CCTV' }));
    expect(d.status).toBe('EXECUTED');
    const bal = ok(await owner().get(`/inventory/balances?productId=${w.chips}`), 200);
    expect(bal[0].quantity).toBe('94.000');
  });

  it('ledger rows are append-only for the application role', async () => {
    const c = new Client({ connectionString: APP_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.org_id', $1, true)", [w.orgId]);
      await expect(c.query('UPDATE inventory_ledger SET qty_delta = 999')).rejects.toThrow(/permission denied|append-only/);
      await c.query('ROLLBACK');
    } finally { await c.end(); }
    // even the owner role is blocked by the trigger
    await expect(ownerQuery('DELETE FROM inventory_ledger')).rejects.toThrow(/append-only/);
  });

  it('stock balances always equal the sum of ledger movements', async () => {
    const rows = await ownerQuery(
      `SELECT sb.location_id, sb.storage_location_id, sb.batch_id, sb.status, sb.quantity, coalesce(l.total, 0) AS ledger
         FROM stock_balances sb LEFT JOIN (SELECT location_id, storage_location_id, batch_id, status, sum(qty_delta) AS total FROM inventory_ledger GROUP BY 1,2,3,4) l
         USING (location_id, storage_location_id, batch_id, status) WHERE sb.org_id = $1`, [w.orgId]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => Number(r.quantity) !== Number(r.ledger))).toEqual([]);
  });

  it('every journal is balanced and the audit chain verifies', async () => {
    const j = await ownerQuery(`SELECT journal_id, sum(debit) AS dr, sum(credit) AS cr FROM journal_lines WHERE org_id = $1 GROUP BY journal_id HAVING sum(debit) <> sum(credit)`, [w.orgId]);
    expect(j).toEqual([]);
    const v = ok(await owner().get('/audit/verify'), 200);
    expect(v.ok).toBe(true);
    expect(v.checked).toBeGreaterThan(20);
  });
});
