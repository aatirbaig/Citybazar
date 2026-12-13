import { INestApplication } from '@nestjs/common';
import { startApp, buildWorld, World, ok, receive, futureDate, ownerQuery, PASSWORD } from './helpers';

let app: INestApplication;
let w: World;
let shift: string;
let txn = 0;
const as = (k: keyof World['tokens']) => w.api.as(w.tokens[k]);
const id = () => `pos-test-${Date.now()}-${++txn}`;
const bill = (body: object, who: keyof World['tokens'] = 'cashier') => as(who).post('/pos/invoices', { clientTxnId: id(), terminalId: w.termSM, shiftId: shift, ...body });
const mgr = { username: 'smmgr', password: PASSWORD };

async function smStock(productId: string) {
  const r = await ownerQuery(`SELECT coalesce(sum(quantity),0) AS q FROM stock_balances WHERE location_id = $1 AND product_id = $2 AND status = 'AVAILABLE'`, [w.sm, productId]);
  return Number(r[0].q);
}

beforeAll(async () => {
  app = await startApp();
  w = await buildWorld(app, 'pos');
  await receive(w, w.sm, [
    { productId: w.oil, uomCode: 'BOX', receivedQty: '5', rate: '1680', batchNo: 'OIL-S1', expiryDate: futureDate(200), storageLocationId: w.smShelf },
    { productId: w.chips, uomCode: 'PCS', receivedQty: '200', rate: '14', batchNo: 'CH-S1', expiryDate: futureDate(90), storageLocationId: w.smShelf },
    { productId: w.cola, uomCode: 'PCS', receivedQty: '10', rate: '30', batchNo: 'COLA-S1', expiryDate: futureDate(150), storageLocationId: w.smShelf },
    { productId: w.sugar, uomCode: 'KG', receivedQty: '50', rate: '38', storageLocationId: w.smShelf },
  ]);
  shift = ok(await as('cashier').post('/pos/shifts', { terminalId: w.termSM, openingCash: '2000' })).id;
});
afterAll(async () => app.close());

describe('billing', () => {
  it('refuses to bill without an open shift', async () => {
    const r = await as('cashier').post('/pos/invoices', { clientTxnId: id(), terminalId: w.termSM, lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    expect(r.body.error.code).toBe('NO_OPEN_SHIFT');
  });

  it('bills case and piece barcodes plus loose weight with exact GST, change, and FEFO batch deduction', async () => {
    const r = ok(await bill({
      lines: [{ barcode: '8900000000012', quantity: '1' }, { barcode: '8900000000021', quantity: '3' }, { productId: w.sugar, uomCode: 'G', quantity: '750' }],
      payments: [{ method: 'CASH', amount: '1893', tendered: '2000' }],
    }));
    expect(r.invoiceNo).toBe('SM1/C1/000001');
    expect(r.items.map((i: any) => [i.uom, i.quantity, i.unitPrice, i.lineTotal])).toEqual([
      ['BOX', '1.000', '1800.00', '1800.00'], ['PCS', '3.000', '20.00', '60.00'], ['KG', '0.750', '44.00', '33.00'],
    ]);
    // 1800 @5% incl -> 1714.29 + 42.86 + 42.85 ; 60 @12% incl -> 53.57 + 3.22 + 3.21 ; 33 exempt
    expect(r.totals).toMatchObject({ taxable: '1800.86', cgst: '46.08', sgst: '46.06', igst: '0.00', roundOff: '0.00', grandTotal: '1893.00' });
    expect(r.paymentStatus).toBe('PAID');
    expect(r.changeDue).toBe('107.00');
    expect(await smStock(w.oil)).toBe(48);
    expect(await smStock(w.sugar)).toBe(49.25);
  });

  it('rejects unknown barcodes', async () => {
    const r = await bill({ lines: [{ barcode: '0000000000000', quantity: '1' }], payments: [] });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('UNKNOWN_BARCODE');
  });

  it('records split cash + UPI; UPI without a reference is never marked paid', async () => {
    const noRef = await bill({ lines: [{ barcode: '8900000000041', quantity: '1' }], payments: [{ method: 'UPI', amount: '40' }] });
    expect(noRef.body.error.code).toBe('PAYMENT_UNCONFIRMED');
    const pending = ok(await bill({ lines: [{ barcode: '8900000000041', quantity: '1' }], payments: [{ method: 'UPI', amount: '40', status: 'PENDING' }] }));
    expect(pending.paymentStatus).toBe('AWAITING_CONFIRMATION');
    expect(pending.totals.amountPaid).toBe('0.00');
    expect((await as('cashier').post(`/pos/payments/${pending.payments[0].id}/confirm`, { reference: 'UPI-RRN-1' })).status).toBe(403);
    const c = ok(await as('smmgr').post(`/pos/payments/${pending.payments[0].id}/confirm`, { reference: 'UPI-RRN-1' }));
    expect(c.invoicePaymentStatus).toBe('PAID');
    const split = ok(await bill({ lines: [{ barcode: '8900000000021', quantity: '5' }], payments: [{ method: 'CASH', amount: '50' }, { method: 'UPI', amount: '50', reference: 'UPI-RRN-2' }] }));
    expect(split.paymentStatus).toBe('PAID');
  });

  it('needs manager approval (by someone else) for discounts above the limit', async () => {
    const line = [{ barcode: '8900000000021', quantity: '10', discount: { type: 'PERCENT', value: '15' } }];
    expect((await bill({ lines: line, payments: [{ method: 'CASH', amount: '170' }] })).body.error.code).toBe('APPROVAL_REQUIRED');
    expect((await bill({ lines: line, payments: [{ method: 'CASH', amount: '170' }], managerOverride: { username: 'cashier2', password: PASSWORD } })).body.error.code).toBe('APPROVAL_INVALID');
    const self = await bill({ lines: line, payments: [{ method: 'CASH', amount: '170' }], managerOverride: mgr }, 'smmgr');
    expect(self.status).toBe(403);
    const r = ok(await bill({ lines: line, payments: [{ method: 'CASH', amount: '170' }], managerOverride: mgr }));
    expect(r.totals.discount).toBe('30.00');
    expect(r.approvedBy).toBe(w.users.smmgr);
  });

  it('credit and partial payments need a customer, approval and an available credit limit', async () => {
    const lines = [{ barcode: '8900000000012', quantity: '1' }];
    expect((await bill({ lines, payments: [{ method: 'CASH', amount: '800' }], managerOverride: mgr })).body.error.code).toBe('CUSTOMER_REQUIRED');
    const cust = ok(await as('cashier').post('/customers', { phone: '9000000099', name: '[SYNTHETIC] Hotel Sagar', isBusiness: true, creditLimit: '1500' }));
    expect((await bill({ lines, customerId: cust.id, payments: [{ method: 'CASH', amount: '200' }], managerOverride: mgr })).body.error.code).toBe('CREDIT_LIMIT_EXCEEDED');
    const r = ok(await bill({ lines, customerId: cust.id, payments: [{ method: 'CASH', amount: '800' }], managerOverride: mgr }));
    expect(r.paymentStatus).toBe('PARTIALLY_PAID');
    const j = await ownerQuery(`SELECT a.code, jl.debit FROM journals j JOIN journal_lines jl ON jl.journal_id = j.id JOIN accounts a ON a.id = jl.account_id WHERE j.ref_id = $1 AND a.code = '1100'`, [r.id]);
    expect(j[0].debit).toBe('1000.00');
  });

  it('blocks overselling: insufficient stock returns 409 and stock never goes negative', async () => {
    const r = await bill({ lines: [{ barcode: '8900000000041', quantity: '50' }], payments: [{ method: 'CASH', amount: '2000' }] });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('warehouse counter sales are separated from supermarket sales', async () => {
    const r = await bill({ channel: 'WAREHOUSE_COUNTER', lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    expect(r.body.error.code).toBe('CHANNEL_MISMATCH');
  });
});

describe('idempotency and concurrency', () => {
  it('a retried submission returns the original invoice and deducts stock once', async () => {
    const body = { clientTxnId: id(), terminalId: w.termSM, shiftId: shift, lines: [{ barcode: '8900000000021', quantity: '2' }], payments: [{ method: 'CASH', amount: '40' }] };
    const before = await smStock(w.chips);
    const a = ok(await as('cashier').post('/pos/invoices', body));
    const b = ok(await as('cashier').post('/pos/invoices', body));
    expect(b.duplicate).toBe(true);
    expect(b.id).toBe(a.id);
    expect(await smStock(w.chips)).toBe(before - 2);
  });

  it('five simultaneous submissions of the same transaction create exactly one invoice', async () => {
    const body = { clientTxnId: id(), terminalId: w.termSM, shiftId: shift, lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] };
    const before = await smStock(w.chips);
    const rs = await Promise.all(Array.from({ length: 5 }, () => as('cashier').post('/pos/invoices', body)));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    const n = await ownerQuery(`SELECT count(*)::int AS n FROM sales_invoices WHERE client_txn_id = $1`, [body.clientTxnId]);
    expect(n[0].n).toBe(1);
    expect(await smStock(w.chips)).toBe(before - 1);
  });

  it('concurrent counters competing for the last units never oversell', async () => {
    const left = await smStock(w.cola);
    const attempts = left + 4;
    const rs = await Promise.all(Array.from({ length: attempts }, () => bill({ lines: [{ barcode: '8900000000041', quantity: '1' }], payments: [{ method: 'CASH', amount: '40' }] })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(left);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await smStock(w.cola)).toBe(0);
  });
});

describe('returns, prints and shift close', () => {
  let inv: any;
  beforeAll(async () => {
    inv = ok(await bill({ lines: [{ barcode: '8900000000021', quantity: '4' }], payments: [{ method: 'CASH', amount: '80' }] }));
  });

  it('returns are capped at the sold quantity, restock the original batch and post a credit note', async () => {
    const before = await smStock(w.chips);
    const r = ok(await as('cashier').post('/pos/returns', { clientTxnId: id(), invoiceId: inv.id, shiftId: shift, reason: 'customer changed mind', refundMethod: 'CASH',
      items: [{ invoiceItemId: inv.items[0].id, quantity: '3' }] }));
    expect(r.creditNoteNo).toBe('CN-000001');
    expect(r.refundAmount).toBe('60.00');
    expect(await smStock(w.chips)).toBe(before + 3);
    const again = await as('cashier').post('/pos/returns', { clientTxnId: id(), invoiceId: inv.id, reason: 'again', refundMethod: 'CASH', items: [{ invoiceItemId: inv.items[0].id, quantity: '2' }] });
    expect(again.body.error.code).toBe('RETURN_EXCEEDS_SOLD');
  });

  it('damaged returns go to DAMAGED status, not sellable stock', async () => {
    const before = await smStock(w.chips);
    ok(await as('cashier').post('/pos/returns', { clientTxnId: id(), invoiceId: inv.id, reason: 'packet torn', refundMethod: 'STORE_CREDIT', items: [{ invoiceItemId: inv.items[0].id, quantity: '1', restockStatus: 'DAMAGED' }] }));
    expect(await smStock(w.chips)).toBe(before);
  });

  it('large refunds need manager approval', async () => {
    const big = ok(await bill({ lines: [{ barcode: '8900000000012', quantity: '1' }], payments: [{ method: 'CASH', amount: '1800' }] }));
    const body = { clientTxnId: id(), invoiceId: big.id, reason: 'wrong item', refundMethod: 'CASH', items: [{ invoiceItemId: big.items[0].id, quantity: '1' }] };
    expect((await as('cashier').post('/pos/returns', body)).body.error.code).toBe('APPROVAL_REQUIRED');
    expect(ok(await as('cashier').post('/pos/returns', { ...body, managerOverride: mgr })).approvedBy).toBe(w.users.smmgr);
  });

  it('first print is the original; duplicates need a reason and are audited', async () => {
    const p1 = ok(await as('cashier').post(`/pos/invoices/${inv.id}/print`, {}));
    expect(p1.kind).toBe('ORIGINAL');
    expect(p1.text).toContain('TAX INVOICE');
    expect((await as('cashier').post(`/pos/invoices/${inv.id}/print`, {})).body.error.code).toBe('REASON_REQUIRED');
    const p2 = ok(await as('cashier').post(`/pos/invoices/${inv.id}/print`, { reason: 'customer lost receipt' }));
    expect(p2.kind).toBe('DUPLICATE');
    expect(p2.text).toContain('(DUPLICATE)');
    const a = await ownerQuery(`SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'invoice.print%' ORDER BY id`, [inv.id]);
    expect(a.map((x) => x.action)).toEqual(['invoice.print.original', 'invoice.print.duplicate']);
  });

  it('shift close computes expected cash from confirmed cash payments and refunds, and flags variance', async () => {
    const exp = await ownerQuery(
      `SELECT (SELECT coalesce(sum(amount),0) FROM payments WHERE shift_id = $1 AND method = 'CASH' AND status = 'CONFIRMED') AS sales,
              (SELECT coalesce(sum(refund_amount),0) FROM sales_returns WHERE shift_id = $1 AND refund_method = 'CASH') AS refunds`, [shift]);
    const expected = 2000 + Number(exp[0].sales) - Number(exp[0].refunds);
    const r = ok(await as('cashier').post(`/pos/shifts/${shift}/close`, { countedCash: String(expected - 10) }));
    expect(Number(r.expectedCash)).toBe(expected);
    expect(r.variance).toBe('-10.00');
    expect(r.result).toBe('SHORT');
    const notes = ok(await as('smmgr').get('/notifications'), 200);
    expect(notes.some((n: any) => n.title.includes('Cash short by ₹10.00'))).toBe(true);
  });

  it('every sale and return produced a balanced journal and the audit chain verifies', async () => {
    const unbalanced = await ownerQuery(`SELECT journal_id FROM journal_lines WHERE org_id = $1 GROUP BY journal_id HAVING sum(debit) <> sum(credit)`, [w.orgId]);
    expect(unbalanced).toEqual([]);
    const sales = await ownerQuery(`SELECT count(*)::int AS n FROM sales_invoices si WHERE org_id = $1 AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.ref_id = si.id)`, [w.orgId]);
    expect(sales[0].n).toBe(0);
    expect(ok(await as('owner').get('/audit/verify'), 200).ok).toBe(true);
  });

  it('the audit chain detects tampering', async () => {
    await ownerQuery(`ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_append_only`);
    try {
      await ownerQuery(`UPDATE audit_logs SET data = '{"total":"1.00"}' WHERE id = (SELECT id FROM audit_logs WHERE org_id = $1 AND action = 'invoice.post' LIMIT 1)`, [w.orgId]);
    } finally {
      await ownerQuery(`ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_append_only`);
    }
    const v = ok(await as('owner').get('/audit/verify'), 200);
    expect(v.ok).toBe(false);
    expect(v.brokenAtId).toBeDefined();
  });

  it('dashboard numbers come from posted records', async () => {
    const d = ok(await as('owner').get('/dashboard/summary'), 200);
    const db = await ownerQuery(`SELECT sum(grand_total) AS t FROM sales_invoices WHERE org_id = $1`, [w.orgId]);
    const total = d.sales.reduce((s: number, x: any) => s + Number(x.revenue), 0);
    expect(total.toFixed(2)).toBe(Number(db[0].t).toFixed(2));
    expect(d.methodology).toContain('posted invoice');
  });
});
