import { Injectable } from '@nestjs/common';
import { d, money, qty, toBaseQty } from '@cbos/domain';
import { DbService, Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { LedgerService, Leg } from '../inventory/ledger.service';
import { PostingService } from '../accounting/posting.service';
import { assertStorageInLocation, getLocation, getProduct, today } from '../common/lookups';
import { nextDocNo } from '../common/sequences';
import { badRequest, conflict, notFound } from '../common/errors';
import { z, uuid, positiveDecimal, nonNegDecimal } from '../common/validation';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const PoBody = z.object({
  supplierId: uuid, locationId: uuid, expectedDate: date.optional(), notes: z.string().optional(),
  items: z.array(z.object({ productId: uuid, uomCode: z.string(), quantity: positiveDecimal, rate: nonNegDecimal, freeQty: nonNegDecimal.default('0'), discountPercent: nonNegDecimal.default('0') })).min(1),
});
export const GrnBody = z.object({
  clientTxnId: z.string().min(8).optional(),
  supplierId: uuid, locationId: uuid, poId: uuid.optional(), supplierInvoiceNo: z.string().optional(), supplierInvoiceDate: date.optional(), notes: z.string().optional(),
  items: z.array(z.object({
    poItemId: uuid.optional(), productId: uuid, uomCode: z.string(),
    receivedQty: nonNegDecimal, rejectedQty: nonNegDecimal.default('0'), freeQty: nonNegDecimal.default('0'), rejectionReason: z.string().optional(),
    rate: nonNegDecimal, discountPercent: nonNegDecimal.default('0'),
    batchNo: z.string().min(1).optional(), mfgDate: date.optional(), expiryDate: date.optional(), mrp: nonNegDecimal.optional(),
    storageLocationId: uuid,
  })).min(1),
});

@Injectable()
export class PurchasingService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly ledger: LedgerService, private readonly posting: PostingService) {}

  createPo(ctx: AuthContext, b: z.infer<typeof PoBody>) {
    ctx.require('purchase.order', b.locationId);
    return this.db.tx(ctx.orgId, async (db) => {
      const poNo = await nextDocNo(db, ctx.orgId, 'PO', 'PO-');
      const po = await db.query(
        `INSERT INTO purchase_orders (org_id, po_no, supplier_id, location_id, status, expected_date, notes, created_by)
         VALUES ($1,$2,$3,$4,'DRAFT',$5,$6,$7) RETURNING id`, [ctx.orgId, poNo, b.supplierId, b.locationId, b.expectedDate ?? null, b.notes ?? null, ctx.userId]);
      for (const it of b.items) {
        const p = await getProduct(db, it.productId);
        await db.query(
          `INSERT INTO purchase_order_items (org_id, po_id, product_id, uom_code, quantity, qty_base, free_qty_base, rate, discount_percent)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [ctx.orgId, po.rows[0].id, it.productId, it.uomCode, it.quantity, toBaseQty(p.units, it.uomCode, it.quantity).toFixed(3),
            d(it.freeQty).gt(0) ? toBaseQty(p.units, it.uomCode, it.freeQty).toFixed(3) : '0', it.rate, it.discountPercent]);
      }
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'po.create', entityType: 'purchase_order', entityId: po.rows[0].id, data: { poNo, items: b.items.length } });
      return { id: po.rows[0].id, poNo, status: 'DRAFT' };
    });
  }

  approvePo(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const po = (await db.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!po) throw notFound('Purchase order');
      ctx.require('purchase.approve', po.location_id);
      if (po.status !== 'DRAFT') throw conflict('INVALID_STATE', `PO is ${po.status}`);
      if (po.created_by === ctx.userId) throw conflict('SELF_APPROVAL', 'A purchase order cannot be approved by its creator');
      await db.query(`UPDATE purchase_orders SET status = 'APPROVED', approved_by = $2, approved_at = now() WHERE id = $1`, [id, ctx.userId]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'po.approve', entityType: 'purchase_order', entityId: id });
      return { id, status: 'APPROVED' };
    });
  }

  /**
   * Posts a goods received note: registers batches/expiry, computes effective
   * unit cost (free scheme stock lowers per-unit cost), puts stock away to the
   * given rack/freezer, and posts Inventory Dr / Accounts payable Cr.
   */
  postGrn(ctx: AuthContext, b: z.infer<typeof GrnBody>) {
    ctx.require('purchase.receive', b.locationId);
    return this.db.tx(ctx.orgId, async (db) => {
      if (b.clientTxnId) {
        const dup = await db.query('SELECT id, grn_no FROM goods_receipts WHERE client_txn_id = $1', [b.clientTxnId]);
        if (dup.rowCount) return { id: dup.rows[0].id, grnNo: dup.rows[0].grn_no, duplicate: true };
      }
      const loc = await getLocation(db, b.locationId);
      if (!['WAREHOUSE', 'STORE'].includes(loc.type)) throw badRequest('INVALID_LOCATION', 'Goods can only be received at a store or warehouse');
      let po: any = null;
      if (b.poId) {
        po = (await db.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [b.poId])).rows[0];
        if (!po) throw notFound('Purchase order');
        if (!['APPROVED', 'PARTIALLY_RECEIVED'].includes(po.status)) throw conflict('INVALID_STATE', `PO is ${po.status}; only approved POs can be received`);
        if (po.supplier_id !== b.supplierId || po.location_id !== b.locationId) throw badRequest('PO_MISMATCH', 'Supplier or location does not match the PO');
      }
      const grnNo = await nextDocNo(db, ctx.orgId, 'GRN', 'GRN-');
      const grn = await db.query(
        `INSERT INTO goods_receipts (org_id, grn_no, po_id, supplier_id, location_id, supplier_invoice_no, supplier_invoice_date, received_by, notes, client_txn_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [ctx.orgId, grnNo, b.poId ?? null, b.supplierId, b.locationId, b.supplierInvoiceNo ?? null, b.supplierInvoiceDate ?? null, ctx.userId, b.notes ?? null, b.clientTxnId ?? null]);
      const grnId = grn.rows[0].id;
      const legs: Leg[] = [];
      let inventoryValue = d(0);
      const lines = [];
      for (const it of b.items) {
        const p = await getProduct(db, it.productId);
        await assertStorageInLocation(db, it.storageLocationId, b.locationId);
        const received = d(it.receivedQty), rejected = d(it.rejectedQty), free = d(it.freeQty);
        if (rejected.gt(received)) throw badRequest('INVALID_QUANTITY', 'Rejected quantity exceeds received quantity');
        if (rejected.gt(0) && !it.rejectionReason) throw badRequest('REASON_REQUIRED', 'A rejection reason is required');
        const paid = received.sub(rejected);
        const factor = d(p.units.find((u) => u.code === it.uomCode)?.factorToBase ?? 0);
        if (factor.lte(0)) throw badRequest('UNIT_NOT_CONFIGURED', `Unit ${it.uomCode} is not configured for ${p.sku}`);
        const acceptedBase = paid.gt(0) ? toBaseQty(p.units, it.uomCode, paid) : d(0);
        const freeBase = free.gt(0) ? toBaseQty(p.units, it.uomCode, free) : d(0);
        const totalBase = acceptedBase.add(freeBase);
        const cost = money(paid.mul(d(it.rate)).mul(d(1).sub(d(it.discountPercent).div(100))));
        const unitCost = totalBase.gt(0) ? cost.div(totalBase).toDecimalPlaces(4) : d(0);
        if (p.is_perishable && !it.expiryDate) throw badRequest('EXPIRY_REQUIRED', `${p.sku} is perishable; expiry date is required`);
        if (it.expiryDate && it.expiryDate < today()) throw badRequest('EXPIRED_ON_RECEIPT', `${p.sku} batch is already expired; reject it instead`);
        const batchNo = it.batchNo ?? (p.is_batch_tracked ? null : `${grnNo}-${p.sku}`);
        if (!batchNo) throw badRequest('BATCH_REQUIRED', `${p.sku} is batch-tracked; batch number is required`);
        let batchId: string;
        const existing = await db.query('SELECT id, expiry_date::text AS expiry, unit_cost FROM batches WHERE product_id = $1 AND batch_no = $2', [p.id, batchNo]);
        if (existing.rowCount) {
          const e = existing.rows[0];
          if ((e.expiry ?? null) !== (it.expiryDate ?? null)) throw conflict('BATCH_EXPIRY_MISMATCH', `Batch ${batchNo} already exists with a different expiry`);
          if (!d(e.unit_cost).eq(unitCost)) throw conflict('BATCH_COST_MISMATCH', `Batch ${batchNo} already exists at a different cost; use a distinct batch number`);
          batchId = e.id;
        } else {
          batchId = (await db.query(
            `INSERT INTO batches (org_id, product_id, batch_no, mfg_date, expiry_date, unit_cost, mrp, supplier_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [ctx.orgId, p.id, batchNo, it.mfgDate ?? null, it.expiryDate ?? null, unitCost.toFixed(4), it.mrp ?? p.mrp, b.supplierId])).rows[0].id;
        }
        const line = await db.query(
          `INSERT INTO goods_receipt_items (org_id, grn_id, po_item_id, product_id, batch_id, uom_code, received_qty, accepted_qty_base, rejected_qty_base,
             free_qty_base, rate, unit_cost_base, storage_location_id, rejection_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [ctx.orgId, grnId, it.poItemId ?? null, p.id, batchId, it.uomCode, it.receivedQty, acceptedBase.toFixed(3),
            rejected.gt(0) ? toBaseQty(p.units, it.uomCode, rejected).toFixed(3) : '0', freeBase.toFixed(3), it.rate, unitCost.toFixed(4), it.storageLocationId, it.rejectionReason ?? null]);
        if (totalBase.gt(0)) {
          legs.push({ locationId: b.locationId, storageLocationId: it.storageLocationId, batchId, status: 'AVAILABLE', productId: p.id,
            qtyDelta: qty(totalBase).toFixed(3), unitCost: unitCost.toFixed(4), refLineId: line.rows[0].id });
        }
        if (it.poItemId) {
          await db.query('UPDATE purchase_order_items SET received_qty_base = received_qty_base + $2 WHERE id = $1 AND po_id = $3', [it.poItemId, acceptedBase.toFixed(3), b.poId]);
        }
        inventoryValue = inventoryValue.add(cost);
        lines.push({ productId: p.id, sku: p.sku, batchId, batchNo, acceptedBase: acceptedBase.toFixed(3), freeBase: freeBase.toFixed(3), unitCost: unitCost.toFixed(4) });
      }
      await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'GRN_RECEIPT', refType: 'GRN', refId: grnId }, legs);
      if (po) {
        const open = await db.query('SELECT count(*)::int AS n FROM purchase_order_items WHERE po_id = $1 AND received_qty_base < qty_base', [po.id]);
        await db.query('UPDATE purchase_orders SET status = $2 WHERE id = $1', [po.id, open.rows[0].n ? 'PARTIALLY_RECEIVED' : 'RECEIVED']);
      }
      await this.posting.post(db, { orgId: ctx.orgId, userId: ctx.userId, refType: 'GRN', refId: grnId, locationId: b.locationId,
        narration: `Goods received ${grnNo} (cost excl. input GST; input tax credit not yet modelled)`,
        lines: [{ account: '1200', debit: inventoryValue.toFixed(2) }, { account: '2000', credit: inventoryValue.toFixed(2) }] });
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'grn.post', entityType: 'goods_receipt', entityId: grnId, data: { grnNo, lines } });
      return { id: grnId, grnNo, lines, inventoryValue: inventoryValue.toFixed(2) };
    });
  }
}
export type { Db };
