import { INestApplication } from '@nestjs/common';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PosStore, SyncEngine, SyncTransport } from '@cbos/pos';
import { startApp, buildWorld, World, ok, receive, futureDate, ownerQuery, Api } from './helpers';

let app: INestApplication;
let w: World;
let store: PosStore;
let cashier: Api;

/** Real transport into the running API (via supertest), with switchable network failures. */
class Link implements SyncTransport {
  mode: 'up' | 'down' | 'lose-ack' = 'up';
  async push(deviceId: string, invoices: unknown[]) {
    if (this.mode === 'down') throw new Error('network unreachable');
    const r = await cashier.post('/pos/sync', { deviceId, invoices });
    if (r.status !== 201) throw new Error(`HTTP ${r.status} ${JSON.stringify(r.body)}`);
    if (this.mode === 'lose-ack') { this.mode = 'up'; throw new Error('connection reset after server commit'); }
    return r.body;
  }
}

async function smStock(productId: string) {
  const r = await ownerQuery(`SELECT coalesce(sum(quantity),0) AS q FROM stock_balances WHERE location_id = $1 AND product_id = $2 AND status = 'AVAILABLE'`, [w.sm, productId]);
  return Number(r[0].q);
}

beforeAll(async () => {
  app = await startApp();
  w = await buildWorld(app, 'sync');
  cashier = w.api.as(w.tokens.cashier);
  await receive(w, w.sm, [
    { productId: w.chips, uomCode: 'PCS', receivedQty: '20', rate: '14', batchNo: 'CH-A', expiryDate: futureDate(90), storageLocationId: w.smShelf },
    { productId: w.sugar, uomCode: 'KG', receivedQty: '10', rate: '38', storageLocationId: w.smShelf },
  ]);
  store = new PosStore(join(mkdtempSync(join(tmpdir(), 'cbos-sync-')), 'pos.sqlite'));
  store.loadCatalog(ok(await cashier.get(`/pos/catalog?terminalId=${w.termSM}`), 200));
});
afterAll(async () => { store.close(); await app.close(); });

describe('offline POS -> cloud synchronisation (real API + PostgreSQL)', () => {
  const link = new Link();
  let engine: SyncEngine;
  beforeAll(() => { engine = new SyncEngine(store, link, 5); });

  it('bills while the network is down and keeps everything queued locally', async () => {
    link.mode = 'down';
    for (let i = 0; i < 12; i++) store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    store.createInvoice({ lines: [{ productId: w.sugar, uomCode: 'G', quantity: '1500' }], payments: [{ method: 'CASH', amount: '66' }] });
    const r = await engine.syncOnce();
    expect(r.failed).toBe(true);
    expect(store.stats().PENDING.count).toBe(13);
    expect(await smStock(w.chips)).toBe(20);
  });

  it('reconnects, survives a lost acknowledgement, and applies each invoice exactly once', async () => {
    link.mode = 'lose-ack';
    expect((await engine.syncOnce()).failed).toBe(true);
    const r = await engine.syncOnce();
    expect(r).toMatchObject({ failed: false, duplicates: 5, synced: 8, rejected: 0 });
    expect(store.stats()).toEqual({ SYNCED: { count: 13, total: '306.00' } });
    const server = await ownerQuery(`SELECT count(*)::int AS n, sum(grand_total) AS t FROM sales_invoices WHERE org_id = $1 AND origin = 'OFFLINE_SYNC'`, [w.orgId]);
    expect(server[0]).toEqual({ n: 13, t: '306.00' });
    expect(await smStock(w.chips)).toBe(8);
    expect(await smStock(w.sugar)).toBe(8.5);
    const nums = await ownerQuery(`SELECT invoice_no FROM sales_invoices WHERE org_id = $1 ORDER BY invoice_no LIMIT 1`, [w.orgId]);
    expect(nums[0].invoice_no).toBe('SM1/C1X/000001');
  });

  it('an offline sale beyond recorded stock is accepted (it happened) but raises a shortfall discrepancy instead of negative stock', async () => {
    store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '10' }], payments: [{ method: 'CASH', amount: '200' }] });
    const r = await engine.syncOnce();
    expect(r.synced).toBe(1);
    expect(await smStock(w.chips)).toBe(0);
    const d = await ownerQuery(`SELECT kind, quantity FROM discrepancies WHERE org_id = $1 AND kind = 'SYNC_STOCK_SHORTFALL'`, [w.orgId]);
    expect(d).toEqual([{ kind: 'SYNC_STOCK_SHORTFALL', quantity: '2.000' }]);
  });

  it('a tampered offline invoice (total does not match server recomputation) is rejected and kept for review', async () => {
    const inv = store.createInvoice({ lines: [{ productId: w.sugar, uomCode: 'KG', quantity: '1' }], payments: [{ method: 'CASH', amount: '44' }] });
    store.db.prepare(`UPDATE outbox SET payload = json_set(payload, '$.offline.grandTotal', '4.00') WHERE client_txn_id = ?`).run(inv.clientTxnId);
    const r = await engine.syncOnce();
    expect(r.rejected).toBe(1);
    const row = store.outbox().find((x: any) => x.client_txn_id === inv.clientTxnId);
    expect(row.status).toBe('REJECTED');
    expect(row.last_error).toContain('SYNC_TOTAL_MISMATCH');
    const logged = await ownerQuery(`SELECT result FROM sync_events WHERE client_txn_id = $1`, [inv.clientTxnId]);
    expect(logged.map((x) => x.result)).toEqual(['REJECTED']);
  });

  it('offline UPI arrives as pending and is not counted as paid until confirmed', async () => {
    store.createInvoice({ lines: [{ productId: w.sugar, uomCode: 'KG', quantity: '1' }], payments: [{ method: 'UPI', amount: '44', reference: 'shown-on-phone' }] });
    await engine.syncOnce();
    const p = await ownerQuery(`SELECT p.status, si.payment_status, si.amount_paid FROM payments p JOIN sales_invoices si ON si.id = p.invoice_id WHERE p.org_id = $1 AND p.method = 'UPI'`, [w.orgId]);
    expect(p).toEqual([{ status: 'PENDING', payment_status: 'AWAITING_CONFIRMATION', amount_paid: '0.00' }]);
  });
});
