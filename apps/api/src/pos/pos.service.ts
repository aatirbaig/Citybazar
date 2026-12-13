import { Injectable } from '@nestjs/common';
import { computeBill, settlePayments, reconcileShiftCash, d, money, toBaseQty, BillLineInput, PaymentInput, DomainError } from '@cbos/domain';
import { DbService, Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { AuthService } from '../auth/auth.service';
import { LedgerService, Leg } from '../inventory/ledger.service';
import { PostingService, PostingLine } from '../accounting/posting.service';
import { NotificationsService } from '../approvals/notifications.service';
import { getProduct, today } from '../common/lookups';
import { nextDocNo, nextNumber } from '../common/sequences';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { z, uuid, positiveDecimal, nonNegDecimal } from '../common/validation';
import { renderThermalReceipt } from './receipt';

const Override = z.object({ username: z.string(), password: z.string() }).optional();
const Discount = z.discriminatedUnion('type', [
  z.object({ type: z.literal('NONE') }),
  z.object({ type: z.literal('PERCENT'), value: nonNegDecimal }),
  z.object({ type: z.literal('AMOUNT'), value: nonNegDecimal }),
]);
const Payment = z.object({
  method: z.enum(['CASH', 'UPI', 'CARD', 'CREDIT']), amount: positiveDecimal, tendered: positiveDecimal.optional(),
  reference: z.string().optional(), status: z.enum(['CONFIRMED', 'PENDING']).optional(),
});
export const InvoiceBody = z.object({
  clientTxnId: z.string().min(8).max(80),
  terminalId: uuid, shiftId: uuid.optional(), customerId: uuid.optional(),
  channel: z.enum(['RETAIL', 'WAREHOUSE_COUNTER', 'B2B']).default('RETAIL'),
  lines: z.array(z.object({
    productId: uuid.optional(), barcode: z.string().optional(), uomCode: z.string().optional(), quantity: positiveDecimal,
    discount: Discount.optional(),
    /** Offline sync only: the price the counter actually charged. Ignored for online bills. */
    unitPrice: nonNegDecimal.optional(),
  }).refine((l) => l.productId || l.barcode, 'productId or barcode is required')).min(1).max(500),
  payments: z.array(Payment).default([]),
  managerOverride: Override,
  /** Offline sync only */
  offline: z.object({ invoiceNo: z.string(), billedAt: z.string().datetime(), grandTotal: nonNegDecimal }).optional(),
});
export const ShiftOpenBody = z.object({ terminalId: uuid, openingCash: nonNegDecimal });
export const ShiftCloseBody = z.object({ countedCash: nonNegDecimal, notes: z.string().optional() });
export const ReturnBody = z.object({
  clientTxnId: z.string().min(8).max(80), invoiceId: uuid, shiftId: uuid.optional(), reason: z.string().min(3),
  refundMethod: z.enum(['CASH', 'UPI', 'CARD', 'STORE_CREDIT', 'NONE']),
  items: z.array(z.object({ invoiceItemId: uuid, quantity: positiveDecimal, restockStatus: z.enum(['AVAILABLE', 'DAMAGED']).default('AVAILABLE') })).min(1),
  managerOverride: Override,
});
export const PrintBody = z.object({ format: z.enum(['THERMAL', 'A4']).default('THERMAL'), reason: z.string().optional() });

type InvoiceInput = z.infer<typeof InvoiceBody>;

@Injectable()
export class PosService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly auth: AuthService,
    private readonly ledger: LedgerService, private readonly posting: PostingService, private readonly notify: NotificationsService) {}

  private async terminal(db: Db, id: string) {
    const t = (await db.query(
      `SELECT d.*, l.code AS location_code, l.type AS location_type, coalesce(l.state_code, o.state_code) AS state_code, o.settings, o.name AS org_name, o.gstin AS org_gstin, l.name AS location_name, l.address
         FROM devices d JOIN locations l ON l.id = d.location_id JOIN organisations o ON o.id = d.org_id
        WHERE d.id = $1 AND d.kind = 'POS_TERMINAL' AND d.is_active`, [id])).rows[0];
    if (!t) throw notFound('POS terminal');
    return t;
  }

  openShift(ctx: AuthContext, b: z.infer<typeof ShiftOpenBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const term = await this.terminal(db, b.terminalId);
      ctx.require('pos.shift', term.location_id);
      const r = await db.query(
        `INSERT INTO cashier_shifts (org_id, location_id, terminal_id, cashier_id, status, opening_cash) VALUES ($1,$2,$3,$4,'OPEN',$5) RETURNING id, opened_at`,
        [ctx.orgId, term.location_id, term.id, ctx.userId, money(b.openingCash).toFixed(2)]).catch((e) => {
        if (e.code === '23505') throw conflict('SHIFT_ALREADY_OPEN', 'This terminal already has an open shift');
        throw e;
      });
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'shift.open', entityType: 'shift', entityId: r.rows[0].id, data: { terminal: term.code, openingCash: b.openingCash } });
      return { id: r.rows[0].id, openedAt: r.rows[0].opened_at };
    });
  }

  closeShift(ctx: AuthContext, shiftId: string, b: z.infer<typeof ShiftCloseBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const s = (await db.query('SELECT * FROM cashier_shifts WHERE id = $1 FOR UPDATE', [shiftId])).rows[0];
      if (!s) throw notFound('Shift');
      if (s.cashier_id !== ctx.userId && !ctx.has('pos.approve', s.location_id)) throw forbidden('Only the cashier or a manager can close this shift');
      ctx.require('pos.shift', s.location_id);
      if (s.status !== 'OPEN') throw conflict('INVALID_STATE', 'Shift is already closed');
      const sales = (await db.query(`SELECT coalesce(sum(amount),0) AS v FROM payments WHERE shift_id = $1 AND method = 'CASH' AND status = 'CONFIRMED'`, [shiftId])).rows[0].v;
      const refunds = (await db.query(`SELECT coalesce(sum(refund_amount),0) AS v FROM sales_returns WHERE shift_id = $1 AND refund_method = 'CASH'`, [shiftId])).rows[0].v;
      const rec = reconcileShiftCash({ openingCash: s.opening_cash, cashSales: sales, cashRefunds: refunds, cashPaidIn: s.cash_paid_in, cashPaidOut: s.cash_paid_out, countedCash: b.countedCash });
      await db.query(`UPDATE cashier_shifts SET status = 'CLOSED', expected_cash = $2, counted_cash = $3, variance = $4, closed_at = now(), closed_by = $5 WHERE id = $1`,
        [shiftId, rec.expectedCash.toFixed(2), rec.countedCash.toFixed(2), rec.variance.toFixed(2), ctx.userId]);
      const byMethod = (await db.query(
        `SELECT method, status, sum(amount) AS total, count(*)::int AS n FROM payments WHERE shift_id = $1 GROUP BY method, status ORDER BY method`, [shiftId])).rows;
      if (!rec.variance.isZero()) {
        await this.notify.create(db, ctx.orgId, { permission: 'pos.approve', severity: rec.variance.abs().gt(100) ? 'CRITICAL' : 'WARNING',
          title: `Cash ${rec.status.toLowerCase()} by ₹${rec.variance.abs().toFixed(2)} at shift close`, body: `Expected ₹${rec.expectedCash.toFixed(2)}, counted ₹${rec.countedCash.toFixed(2)}`, refType: 'SHIFT', refId: shiftId });
      }
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'shift.close', entityType: 'shift', entityId: shiftId,
        data: { expected: rec.expectedCash.toFixed(2), counted: rec.countedCash.toFixed(2), variance: rec.variance.toFixed(2), notes: b.notes } });
      return { id: shiftId, status: 'CLOSED', expectedCash: rec.expectedCash.toFixed(2), countedCash: rec.countedCash.toFixed(2), variance: rec.variance.toFixed(2), result: rec.status, cashSales: d(sales).toFixed(2), cashRefunds: d(refunds).toFixed(2), payments: byMethod };
    });
  }

  /** Online billing at a counter. Idempotent on clientTxnId. */
  createInvoice(ctx: AuthContext, b: InvoiceInput) {
    return this.postInvoice(ctx, b, 'ONLINE');
  }

  /** Applies a batch of invoices recorded offline. Each is its own transaction; duplicates are detected, never re-applied. */
  async sync(ctx: AuthContext, deviceId: string, invoices: InvoiceInput[]) {
    const results = [];
    for (const inv of invoices) {
      let result: 'APPLIED' | 'DUPLICATE' | 'REJECTED';
      let detail: Record<string, unknown>;
      try {
        const r = await this.postInvoice(ctx, inv, 'OFFLINE_SYNC');
        result = r.duplicate ? 'DUPLICATE' : 'APPLIED';
        detail = { invoiceId: r.id, invoiceNo: r.invoiceNo, stockShortfalls: r.stockShortfalls ?? [] };
      } catch (e) {
        const err = e instanceof AppError || e instanceof DomainError ? e : null;
        result = 'REJECTED';
        detail = { code: (err as any)?.code ?? 'INTERNAL', message: err?.message ?? 'Internal error' };
        if (!err) console.error(e);
      }
      await this.db.tx(ctx.orgId, (db) => db.query('INSERT INTO sync_events (org_id, device_id, client_txn_id, kind, result, detail) VALUES ($1,$2,$3,$4,$5,$6)',
        [ctx.orgId, deviceId, inv.clientTxnId, 'SALES_INVOICE', result, detail]));
      results.push({ clientTxnId: inv.clientTxnId, result, ...detail });
    }
    return { results };
  }

  private async existing(db: Db, clientTxnId: string) {
    const r = await db.query('SELECT id FROM sales_invoices WHERE client_txn_id = $1', [clientTxnId]);
    return r.rows[0]?.id as string | undefined;
  }

  private async postInvoice(ctx: AuthContext, b: InvoiceInput, origin: 'ONLINE' | 'OFFLINE_SYNC'): Promise<any> {
    try {
      return await this.db.tx(ctx.orgId, (db) => this.postInvoiceTx(db, ctx, b, origin));
    } catch (e) {
      // A concurrent retry of the same transaction won the race: return the stored result.
      if ((e as any).code === '23505' && String((e as any).constraint).includes('client_txn_id')) {
        return this.db.tx(ctx.orgId, async (db) => ({ ...(await this.invoiceDetail(db, (await this.existing(db, b.clientTxnId))!)), duplicate: true }));
      }
      throw e;
    }
  }

  private async postInvoiceTx(db: Db, ctx: AuthContext, b: InvoiceInput, origin: 'ONLINE' | 'OFFLINE_SYNC') {
    const dup = await this.existing(db, b.clientTxnId);
    if (dup) return { ...(await this.invoiceDetail(db, dup)), duplicate: true };

    const term = await this.terminal(db, b.terminalId);
    ctx.require('pos.bill', term.location_id);
    const settings = term.settings ?? {};
    if (b.channel === 'WAREHOUSE_COUNTER' && term.location_type !== 'WAREHOUSE') throw badRequest('CHANNEL_MISMATCH', 'Warehouse counter sales must be billed on a warehouse terminal');
    if (b.channel === 'RETAIL' && term.location_type === 'WAREHOUSE') throw badRequest('CHANNEL_MISMATCH', 'Sales on a warehouse terminal are recorded as WAREHOUSE_COUNTER');

    let shiftId: string | null = b.shiftId ?? null;
    if (origin === 'ONLINE') {
      const s = shiftId ? (await db.query(`SELECT * FROM cashier_shifts WHERE id = $1`, [shiftId])).rows[0] : null;
      if (!s || s.status !== 'OPEN' || s.terminal_id !== term.id) throw conflict('NO_OPEN_SHIFT', 'Open a cashier shift on this terminal before billing');
    }

    let customer: any = null;
    if (b.customerId) {
      customer = (await db.query('SELECT * FROM customers WHERE id = $1', [b.customerId])).rows[0];
      if (!customer) throw notFound('Customer');
    }
    if (b.channel === 'B2B' && !customer) throw badRequest('CUSTOMER_REQUIRED', 'B2B invoices need a customer');
    const placeOfSupply = (customer?.gstin && customer?.state_code) || term.state_code;
    const interState = placeOfSupply !== term.state_code;

    // Resolve products and prices from the master. Clients never set online prices.
    const lineInputs: BillLineInput[] = [];
    const resolved: Array<{ productId: string; uomCode: string; qtyBase: string; isBatch: boolean }> = [];
    let priceIncludesTax: boolean | null = null;
    for (const [i, l] of b.lines.entries()) {
      let productId = l.productId, uomCode = l.uomCode;
      if (l.barcode) {
        const bc = (await db.query('SELECT product_id, uom_code FROM product_barcodes WHERE barcode = $1', [l.barcode])).rows[0];
        if (!bc) throw new AppError(404, 'UNKNOWN_BARCODE', `Barcode ${l.barcode} is not in the catalogue`);
        productId = bc.product_id;
        uomCode = uomCode ?? bc.uom_code;
      }
      const p = await getProduct(db, productId!);
      uomCode = uomCode ?? p.base_uom;
      const factor = d(p.units.find((u) => u.code === uomCode)?.factorToBase ?? 0);
      if (factor.lte(0)) throw badRequest('UNIT_NOT_CONFIGURED', `Unit ${uomCode} is not configured for ${p.sku}`);
      if (priceIncludesTax === null) priceIncludesTax = p.price_includes_tax;
      else if (priceIncludesTax !== p.price_includes_tax) throw badRequest('MIXED_TAX_MODE', 'Tax-inclusive and tax-exclusive products cannot be mixed on one invoice');
      const masterUnit = b.channel === 'B2B' && p.wholesale_price ? p.wholesale_price : p.retail_price;
      const qtyBase = toBaseQty(p.units, uomCode!, l.quantity);
      // Sub-units (e.g. grams of a per-kg item) are billed in the base unit so price precision is never lost.
      const billInBase = factor.lt(1);
      const billUom = billInBase ? p.base_uom : uomCode!;
      const billQty = billInBase ? qtyBase.toFixed(3) : l.quantity;
      const billFactor = billInBase ? d(1) : factor;
      const unitPrice = origin === 'OFFLINE_SYNC' && l.unitPrice != null ? l.unitPrice : d(masterUnit).mul(billFactor).toFixed(2);
      lineInputs.push({
        lineNo: i + 1, productId: p.id, description: p.name, quantity: billQty, unitPrice,
        mrp: p.mrp ? d(p.mrp).mul(billFactor).toFixed(2) : null, gstRatePercent: p.gst_rate, cessRatePercent: p.cess_rate, hsnCode: p.hsn_code,
        discount: l.discount as BillLineInput['discount'],
      });
      resolved.push({ productId: p.id, uomCode: billUom, qtyBase: qtyBase.toFixed(3), isBatch: p.is_batch_tracked });
    }
    const bill = computeBill(lineInputs, {
      priceIncludesTax: priceIncludesTax ?? true, interState, roundToRupee: settings.roundToRupee ?? true,
      managerApprovalDiscountPercent: settings.posDiscountApprovalPercent ?? 10,
    });
    if (origin === 'OFFLINE_SYNC') {
      if (!b.offline) throw badRequest('OFFLINE_META_REQUIRED', 'Offline invoices must include invoiceNo, billedAt and grandTotal');
      if (!money(b.offline.grandTotal).eq(bill.grandTotal)) {
        throw conflict('SYNC_TOTAL_MISMATCH', `Server total ₹${bill.grandTotal.toFixed(2)} differs from POS total ₹${money(b.offline.grandTotal).toFixed(2)}`);
      }
      const expectedPrefix = `${term.location_code}/${term.code}X/`;
      if (!b.offline.invoiceNo.startsWith(expectedPrefix)) throw badRequest('INVALID_INVOICE_NO', `Offline invoice numbers for this terminal must start with ${expectedPrefix}`);
    }

    // Payments: electronic payments count only with confirmation; anything unpaid is credit needing approval.
    const settlement = settlePayments(bill.grandTotal, b.payments as PaymentInput[]);
    let approvedBy: string | null = null;
    const needsApproval = bill.requiresApproval || settlement.requiresCreditApproval;
    if (needsApproval) {
      if (settlement.requiresCreditApproval && !customer) throw badRequest('CUSTOMER_REQUIRED', 'Credit or partially paid bills need a customer');
      if (origin === 'ONLINE') approvedBy = await this.auth.verifyOverride(db, ctx, b.managerOverride, 'pos.approve', term.location_id);
      else if (b.managerOverride) approvedBy = await this.auth.verifyOverride(db, ctx, b.managerOverride, 'pos.approve', term.location_id);
      else throw new AppError(403, 'APPROVAL_REQUIRED', 'Offline bills with discounts above limit or credit need a recorded manager approval');
    }
    if (settlement.requiresCreditApproval && customer) {
      const outstanding = (await db.query(
        `SELECT coalesce(sum(grand_total - amount_paid),0) AS v FROM sales_invoices WHERE customer_id = $1 AND status = 'POSTED'`, [customer.id])).rows[0].v;
      const newDue = settlement.balanceDue;
      if (d(outstanding).add(newDue).gt(d(customer.credit_limit))) {
        throw conflict('CREDIT_LIMIT_EXCEEDED', `Customer credit limit ₹${customer.credit_limit} would be exceeded (outstanding ₹${d(outstanding).toFixed(2)})`);
      }
    }

    const invoiceNo = origin === 'OFFLINE_SYNC' ? b.offline!.invoiceNo
      : `${term.location_code}/${term.code}/${String(await nextNumber(db, ctx.orgId, `INV:${term.id}`)).padStart(6, '0')}`;
    const billedAt = origin === 'OFFLINE_SYNC' ? b.offline!.billedAt : new Date().toISOString();
    const inv = await db.query(
      `INSERT INTO sales_invoices (org_id, invoice_no, client_txn_id, location_id, terminal_id, shift_id, cashier_id, customer_id, channel, origin,
         place_of_supply, is_interstate, price_includes_tax, gross_amount, discount_amount, taxable_value, cgst, sgst, igst, cess, round_off, grand_total,
         amount_paid, payment_status, approved_by, billed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING id`,
      [ctx.orgId, invoiceNo, b.clientTxnId, term.location_id, term.id, shiftId, ctx.userId, customer?.id ?? null, b.channel, origin,
        placeOfSupply, interState, priceIncludesTax ?? true, bill.grossAmount.toFixed(2), bill.totalDiscount.toFixed(2), bill.taxableValue.toFixed(2),
        bill.cgst.toFixed(2), bill.sgst.toFixed(2), bill.igst.toFixed(2), bill.cess.toFixed(2), bill.roundOff.toFixed(2), bill.grandTotal.toFixed(2),
        settlement.confirmedPaid.toFixed(2), settlement.status, approvedBy, billedAt]);
    const invoiceId = inv.rows[0].id;

    const legs: Leg[] = [];
    let cogs = d(0);
    const shortfalls = [];
    for (const [i, line] of bill.lines.entries()) {
      const r = resolved[i];
      const item = await db.query(
        `INSERT INTO sales_invoice_items (org_id, invoice_id, line_no, product_id, description, hsn_code, uom_code, quantity, qty_base, unit_price, mrp,
           gross_amount, scheme_discount, manual_discount, taxable_value, gst_rate, cgst, sgst, igst, cess, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
        [ctx.orgId, invoiceId, line.lineNo, r.productId, line.description, line.hsnCode, r.uomCode, line.quantity.toFixed(3), r.qtyBase,
          line.unitPrice.toFixed(2), lineInputs[i].mrp ?? null, line.grossAmount.toFixed(2), line.schemeDiscount.toFixed(2), line.manualDiscount.toFixed(2),
          line.taxableValue.toFixed(2), line.gstRatePercent.toFixed(2), line.cgst.toFixed(2), line.sgst.toFixed(2), line.igst.toFixed(2), line.cess.toFixed(2), line.lineTotal.toFixed(2)]);
      // FEFO batch deduction. Online: insufficient stock blocks the sale. Offline: the sale already
      // happened, so deduct what exists and raise a stock-shortfall discrepancy instead of going negative.
      const alloc = await this.ledger.allocate(db, term.location_id, r.productId, r.qtyBase, today(), origin === 'OFFLINE_SYNC');
      let lineCost = d(0);
      for (const a of alloc.allocations) {
        await db.query(`INSERT INTO sales_invoice_item_batches (org_id, invoice_item_id, batch_id, storage_location_id, qty_base, unit_cost) VALUES ($1,$2,$3,$4,$5,$6)`,
          [ctx.orgId, item.rows[0].id, a.batchId, a.storageLocationId, a.quantity, a.unitCost]);
        legs.push({ locationId: term.location_id, storageLocationId: a.storageLocationId, batchId: a.batchId, status: 'AVAILABLE', productId: r.productId,
          qtyDelta: `-${a.quantity}`, unitCost: a.unitCost, refLineId: item.rows[0].id });
        lineCost = lineCost.add(d(a.quantity).mul(d(a.unitCost)));
      }
      await db.query('UPDATE sales_invoice_items SET cost_amount = $2 WHERE id = $1', [item.rows[0].id, money(lineCost).toFixed(2)]);
      cogs = cogs.add(money(lineCost));
      if (alloc.shortfall.gt(0)) {
        const no = await nextDocNo(db, ctx.orgId, 'DSC', 'DSC-');
        await db.query(
          `INSERT INTO discrepancies (org_id, discrepancy_no, kind, ref_type, ref_id, ref_line_id, product_id, quantity, value) VALUES ($1,$2,'SYNC_STOCK_SHORTFALL','SALES_INVOICE',$3,$4,$5,$6,0)`,
          [ctx.orgId, no, invoiceId, item.rows[0].id, r.productId, alloc.shortfall.toFixed(3)]);
        await this.notify.create(db, ctx.orgId, { permission: 'discrepancy.resolve', severity: 'WARNING', title: `Offline sale exceeded recorded stock (${line.description})`,
          body: `${invoiceNo}: ${alloc.shortfall.toFixed(3)} units sold without matching system stock. Check for unrecorded receipts or count errors.`, refType: 'DISCREPANCY' });
        shortfalls.push({ productId: r.productId, shortfall: alloc.shortfall.toFixed(3), discrepancyNo: no });
      }
    }
    if (legs.length) await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'SALE', refType: 'SALES_INVOICE', refId: invoiceId }, legs);

    for (const p of settlement.normalized) {
      await db.query(
        `INSERT INTO payments (org_id, invoice_id, method, amount, status, reference, tendered, shift_id, received_by, confirmed_by, confirmed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $5 = 'CONFIRMED' THEN now() END)`,
        [ctx.orgId, invoiceId, p.method, p.amount.toFixed(2), p.status, p.reference, p.tendered?.toFixed(2) ?? null, shiftId, ctx.userId, p.status === 'CONFIRMED' ? ctx.userId : null]);
    }

    // Accounting: receivables side by payment method, income + output taxes, then COGS.
    const cash = settlement.normalized.filter((p) => p.method === 'CASH').reduce((a, p) => a.add(p.amount), d(0));
    const electronic = settlement.normalized.filter((p) => p.method === 'UPI' || p.method === 'CARD').reduce((a, p) => a.add(p.amount), d(0));
    const receivable = bill.grandTotal.sub(cash).sub(electronic);
    const lines: PostingLine[] = [
      { account: '1000', debit: cash.toFixed(2) }, { account: '1010', debit: electronic.toFixed(2) }, { account: '1100', debit: receivable.toFixed(2) },
      { account: '4000', credit: bill.taxableValue.toFixed(2) }, { account: '2100', credit: bill.cgst.toFixed(2) }, { account: '2101', credit: bill.sgst.toFixed(2) },
      { account: '2102', credit: bill.igst.toFixed(2) }, { account: '2103', credit: bill.cess.toFixed(2) },
      bill.roundOff.gte(0) ? { account: '4900', credit: bill.roundOff.toFixed(2) } : { account: '4900', debit: bill.roundOff.abs().toFixed(2) },
    ];
    if (cogs.gt(0)) lines.push({ account: '5000', debit: cogs.toFixed(2) }, { account: '1200', credit: cogs.toFixed(2) });
    await this.posting.post(db, { orgId: ctx.orgId, userId: ctx.userId, refType: 'SALES_INVOICE', refId: invoiceId, locationId: term.location_id, narration: `Sale ${invoiceNo}`, lines });

    await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'invoice.post', entityType: 'sales_invoice', entityId: invoiceId,
      data: { invoiceNo, origin, channel: b.channel, total: bill.grandTotal.toFixed(2), approvedBy, paymentStatus: settlement.status } });
    return { ...(await this.invoiceDetail(db, invoiceId)), duplicate: false, changeDue: settlement.changeDue.toFixed(2), stockShortfalls: shortfalls };
  }

  async invoiceDetail(db: Db, id: string) {
    const inv = (await db.query(
      `SELECT si.*, l.code AS location_code, l.name AS location_name, l.address, d.code AS terminal_code, u.username AS cashier, c.phone AS customer_phone, c.name AS customer_name, c.gstin AS customer_gstin,
              o.name AS org_name, o.gstin AS org_gstin
         FROM sales_invoices si JOIN locations l ON l.id = si.location_id JOIN devices d ON d.id = si.terminal_id JOIN users u ON u.id = si.cashier_id
         JOIN organisations o ON o.id = si.org_id LEFT JOIN customers c ON c.id = si.customer_id WHERE si.id = $1`, [id])).rows[0];
    if (!inv) throw notFound('Invoice');
    const items = (await db.query('SELECT * FROM sales_invoice_items WHERE invoice_id = $1 ORDER BY line_no', [id])).rows;
    const payments = (await db.query('SELECT id, method, amount, status, reference, tendered FROM payments WHERE invoice_id = $1 ORDER BY created_at', [id])).rows;
    return {
      id: inv.id, invoiceNo: inv.invoice_no, clientTxnId: inv.client_txn_id, status: inv.status, channel: inv.channel, origin: inv.origin,
      billedAt: inv.billed_at, locationCode: inv.location_code, terminalCode: inv.terminal_code, cashier: inv.cashier,
      customer: inv.customer_id ? { id: inv.customer_id, phone: inv.customer_phone, name: inv.customer_name, gstin: inv.customer_gstin } : null,
      placeOfSupply: inv.place_of_supply, isInterstate: inv.is_interstate,
      totals: { gross: inv.gross_amount, discount: inv.discount_amount, taxable: inv.taxable_value, cgst: inv.cgst, sgst: inv.sgst, igst: inv.igst, cess: inv.cess, roundOff: inv.round_off, grandTotal: inv.grand_total, amountPaid: inv.amount_paid },
      paymentStatus: inv.payment_status, approvedBy: inv.approved_by,
      items: items.map((i) => ({ id: i.id, lineNo: i.line_no, productId: i.product_id, description: i.description, hsn: i.hsn_code, uom: i.uom_code, quantity: i.quantity,
        unitPrice: i.unit_price, mrp: i.mrp, discount: d(i.scheme_discount).add(d(i.manual_discount)).toFixed(2), taxable: i.taxable_value, gstRate: i.gst_rate,
        cgst: i.cgst, sgst: i.sgst, igst: i.igst, lineTotal: i.line_total, returnedQty: i.returned_qty })),
      payments,
      header: { orgName: inv.org_name, orgGstin: inv.org_gstin, locationName: inv.location_name, address: inv.address },
    };
  }

  getInvoice(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const inv = await this.invoiceDetail(db, id);
      const loc = (await db.query('SELECT location_id FROM sales_invoices WHERE id = $1', [id])).rows[0].location_id;
      if (!ctx.has('pos.bill', loc) && !ctx.has('reports.read', loc)) throw forbidden();
      return inv;
    });
  }

  /** First print is ORIGINAL; every later print is a DUPLICATE with a mandatory reason and audit entry. */
  print(ctx: AuthContext, id: string, b: z.infer<typeof PrintBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const inv = await this.invoiceDetail(db, id);
      const loc = (await db.query('SELECT location_id FROM sales_invoices WHERE id = $1 FOR UPDATE', [id])).rows[0].location_id;
      ctx.require('pos.bill', loc);
      const prior = (await db.query('SELECT count(*)::int AS n FROM invoice_prints WHERE invoice_id = $1', [id])).rows[0].n;
      const kind = prior === 0 ? 'ORIGINAL' : 'DUPLICATE';
      if (kind === 'DUPLICATE' && !b.reason) throw badRequest('REASON_REQUIRED', 'A reason is required to print a duplicate invoice');
      await db.query('INSERT INTO invoice_prints (org_id, invoice_id, kind, format, printed_by, reason) VALUES ($1,$2,$3,$4,$5,$6)', [ctx.orgId, id, kind, b.format, ctx.userId, b.reason ?? null]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: `invoice.print.${kind.toLowerCase()}`, entityType: 'sales_invoice', entityId: id, data: { format: b.format, reason: b.reason, printNo: prior + 1 } });
      return { kind, printNo: prior + 1, text: b.format === 'THERMAL' ? renderThermalReceipt(inv, kind === 'DUPLICATE') : null, invoice: inv };
    });
  }

  confirmPayment(ctx: AuthContext, paymentId: string, reference: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const p = (await db.query('SELECT p.*, si.location_id, si.grand_total FROM payments p JOIN sales_invoices si ON si.id = p.invoice_id WHERE p.id = $1 FOR UPDATE OF p', [paymentId])).rows[0];
      if (!p) throw notFound('Payment');
      ctx.require('pos.payment.confirm', p.location_id);
      if (p.status !== 'PENDING' || !['UPI', 'CARD'].includes(p.method)) throw conflict('INVALID_STATE', 'Only pending UPI/card payments can be confirmed');
      await db.query(`UPDATE payments SET status = 'CONFIRMED', reference = $2, confirmed_by = $3, confirmed_at = now() WHERE id = $1`, [paymentId, reference, ctx.userId]);
      const paid = (await db.query(`SELECT coalesce(sum(amount),0) AS v FROM payments WHERE invoice_id = $1 AND status = 'CONFIRMED' AND method <> 'CREDIT'`, [p.invoice_id])).rows[0].v;
      const status = d(paid).gte(d(p.grand_total)) ? 'PAID' : 'PARTIALLY_PAID';
      await db.query('UPDATE sales_invoices SET amount_paid = $2, payment_status = $3 WHERE id = $1', [p.invoice_id, d(paid).toFixed(2), status]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'payment.confirm', entityType: 'payment', entityId: paymentId, data: { reference, amount: p.amount } });
      return { paymentId, status: 'CONFIRMED', invoicePaymentStatus: status };
    });
  }

  /** Returns against an original invoice: quantity-capped, restocks original batches, credit note + reversal journal. */
  createReturn(ctx: AuthContext, b: z.infer<typeof ReturnBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const dup = (await db.query('SELECT id, credit_note_no, refund_amount FROM sales_returns WHERE client_txn_id = $1', [b.clientTxnId])).rows[0];
      if (dup) return { id: dup.id, creditNoteNo: dup.credit_note_no, refundAmount: dup.refund_amount, duplicate: true };
      const inv = (await db.query('SELECT * FROM sales_invoices WHERE id = $1 FOR UPDATE', [b.invoiceId])).rows[0];
      if (!inv) throw notFound('Invoice');
      ctx.require('pos.return', inv.location_id);
      if (inv.status !== 'POSTED') throw conflict('INVALID_STATE', 'Invoice is not posted');
      const settings = (await db.query('SELECT settings FROM organisations WHERE id = $1', [ctx.orgId])).rows[0].settings ?? {};
      let refund = d(0), taxable = d(0), cgst = d(0), sgst = d(0), igst = d(0), cess = d(0), cost = d(0);
      const legs: Leg[] = [];
      const lines = [];
      for (const it of b.items) {
        const item = (await db.query('SELECT * FROM sales_invoice_items WHERE id = $1 AND invoice_id = $2 FOR UPDATE', [it.invoiceItemId, inv.id])).rows[0];
        if (!item) throw notFound('Invoice line');
        const q = d(it.quantity);
        if (q.add(d(item.returned_qty)).gt(d(item.quantity))) throw conflict('RETURN_EXCEEDS_SOLD', `Line ${item.line_no}: cannot return more than was sold (${d(item.quantity).sub(d(item.returned_qty)).toFixed(3)} remaining)`);
        const ratio = q.div(d(item.quantity));
        const lineRefund = money(d(item.line_total).mul(ratio));
        const lt = money(d(item.taxable_value).mul(ratio));
        const lcess = money(d(item.cess).mul(ratio));
        const gst = lineRefund.sub(lt).sub(lcess);
        if (d(item.igst).gt(0)) igst = igst.add(gst); else { const c = money(gst.div(2)); cgst = cgst.add(c); sgst = sgst.add(gst.sub(c)); }
        refund = refund.add(lineRefund); taxable = taxable.add(lt); cess = cess.add(lcess);
        const qtyBase = money(d(item.qty_base).mul(ratio)).toDecimalPlaces(3);
        // restock into the batches originally consumed (latest-consumed first)
        let remaining = qtyBase;
        const batches = (await db.query('SELECT * FROM sales_invoice_item_batches WHERE invoice_item_id = $1 ORDER BY id DESC FOR UPDATE', [item.id])).rows;
        for (const bt of batches) {
          if (remaining.lte(0)) break;
          const room = d(bt.qty_base).sub(d(bt.returned_qty_base));
          const take = room.lt(remaining) ? room : remaining;
          if (take.lte(0)) continue;
          await db.query('UPDATE sales_invoice_item_batches SET returned_qty_base = returned_qty_base + $2 WHERE id = $1', [bt.id, take.toFixed(3)]);
          legs.push({ locationId: inv.location_id, storageLocationId: bt.storage_location_id, batchId: bt.batch_id, status: it.restockStatus, productId: item.product_id,
            qtyDelta: take.toFixed(3), unitCost: bt.unit_cost, refLineId: item.id });
          cost = cost.add(money(take.mul(d(bt.unit_cost))));
          remaining = remaining.sub(take);
        }
        await db.query('UPDATE sales_invoice_items SET returned_qty = returned_qty + $2 WHERE id = $1', [item.id, q.toFixed(3)]);
        lines.push({ item, q, qtyBase, lineRefund, restock: it.restockStatus });
      }
      let approvedBy: string | null = null;
      if (refund.gt(d(settings.refundApprovalAbove ?? 500)) || b.refundMethod === 'CASH' && inv.payment_status !== 'PAID') {
        approvedBy = await this.auth.verifyOverride(db, ctx, b.managerOverride, 'pos.approve', inv.location_id);
      }
      const cn = await nextDocNo(db, ctx.orgId, `CN:${inv.location_id}`, 'CN-');
      const r = await db.query(
        `INSERT INTO sales_returns (org_id, credit_note_no, client_txn_id, invoice_id, location_id, reason, refund_method, refund_amount, taxable_value, tax_amount, shift_id, processed_by, approved_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [ctx.orgId, cn, b.clientTxnId, inv.id, inv.location_id, b.reason, b.refundMethod, b.refundMethod === 'NONE' ? '0' : refund.toFixed(2), taxable.toFixed(2),
          refund.sub(taxable).toFixed(2), b.shiftId ?? null, ctx.userId, approvedBy]);
      for (const l of lines) {
        await db.query(`INSERT INTO sales_return_items (org_id, return_id, invoice_item_id, quantity, qty_base, restock_status, refund_amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [ctx.orgId, r.rows[0].id, l.item.id, l.q.toFixed(3), l.qtyBase.toFixed(3), l.restock, l.lineRefund.toFixed(2)]);
      }
      if (legs.length) await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'SALE_RETURN', refType: 'SALES_RETURN', refId: r.rows[0].id, reason: b.reason }, legs);
      const creditAccount = { CASH: '1000', UPI: '1010', CARD: '1010', STORE_CREDIT: '2200', NONE: '1100' }[b.refundMethod];
      const jl: PostingLine[] = [
        { account: '4000', debit: taxable.toFixed(2) }, { account: '2100', debit: cgst.toFixed(2) }, { account: '2101', debit: sgst.toFixed(2) },
        { account: '2102', debit: igst.toFixed(2) }, { account: '2103', debit: cess.toFixed(2) }, { account: creditAccount, credit: refund.toFixed(2) },
      ];
      if (cost.gt(0)) jl.push({ account: '1200', debit: cost.toFixed(2) }, { account: '5000', credit: cost.toFixed(2) });
      await this.posting.post(db, { orgId: ctx.orgId, userId: ctx.userId, refType: 'SALES_RETURN', refId: r.rows[0].id, locationId: inv.location_id, narration: `Credit note ${cn} against ${inv.invoice_no}`, lines: jl });
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'return.post', entityType: 'sales_return', entityId: r.rows[0].id,
        data: { creditNoteNo: cn, invoiceNo: inv.invoice_no, refund: refund.toFixed(2), refundMethod: b.refundMethod, approvedBy, reason: b.reason } });
      return { id: r.rows[0].id, creditNoteNo: cn, refundAmount: refund.toFixed(2), taxable: taxable.toFixed(2), approvedBy, duplicate: false };
    });
  }

  terminals(ctx: AuthContext) {
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `SELECT d.id, d.code, d.name, d.location_id, l.code AS location_code, l.type AS location_type,
                (SELECT row_to_json(s) FROM (SELECT id, cashier_id, opened_at, opening_cash FROM cashier_shifts WHERE terminal_id = d.id AND status = 'OPEN') s) AS open_shift
           FROM devices d JOIN locations l ON l.id = d.location_id WHERE d.kind = 'POS_TERMINAL' AND d.is_active ORDER BY l.code, d.code`);
      return r.rows.filter((t) => ctx.has('pos.bill', t.location_id));
    });
  }

  /** Catalogue snapshot for offline POS: products, units, barcodes, prices and tax for a terminal. */
  catalog(ctx: AuthContext, terminalId: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const term = await this.terminal(db, terminalId);
      ctx.require('pos.bill', term.location_id);
      const products = (await db.query(
        `SELECT p.id, p.sku, p.name, p.base_uom, p.mrp, p.retail_price, p.wholesale_price, p.price_includes_tax, p.hsn_code, p.is_weighed, t.gst_rate, t.cess_rate,
                p.updated_at FROM products p JOIN tax_rates t ON t.id = p.tax_rate_id WHERE p.is_active ORDER BY p.sku`)).rows;
      const units = (await db.query('SELECT pu.product_id, pu.uom_code, pu.factor_to_base, u.allows_fraction FROM product_units pu JOIN uoms u ON u.code = pu.uom_code')).rows;
      const barcodes = (await db.query('SELECT product_id, barcode, uom_code FROM product_barcodes')).rows;
      return {
        generatedAt: new Date().toISOString(),
        terminal: { id: term.id, code: term.code, locationId: term.location_id, locationCode: term.location_code, stateCode: term.state_code, locationType: term.location_type },
        settings: { roundToRupee: term.settings?.roundToRupee ?? true, posDiscountApprovalPercent: term.settings?.posDiscountApprovalPercent ?? 10 },
        products, units, barcodes,
      };
    });
  }
}
