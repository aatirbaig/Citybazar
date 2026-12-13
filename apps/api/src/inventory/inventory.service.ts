import { Injectable } from '@nestjs/common';
import { d } from '@cbos/domain';
import { DbService } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { LedgerService, StockStatus } from './ledger.service';
import { assertStorageInLocation, getProduct } from '../common/lookups';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { z, uuid, positiveDecimal, decimalStr } from '../common/validation';
import { NotificationsService } from '../approvals/notifications.service';

const STATUSES = ['AVAILABLE', 'QUARANTINE', 'DAMAGED', 'EXPIRED'] as const;
export const RelocateBody = z.object({ locationId: uuid, productId: uuid, batchId: uuid, fromStorageLocationId: uuid, toStorageLocationId: uuid, quantity: positiveDecimal, status: z.enum(STATUSES).default('AVAILABLE') });
export const AdjustmentBody = z.object({
  locationId: uuid, reason: z.string().min(5),
  lines: z.array(z.object({ productId: uuid, batchId: uuid, storageLocationId: uuid, status: z.enum(STATUSES).default('AVAILABLE'), qtyDelta: decimalStr.refine((s) => Number(s) !== 0, 'cannot be zero') })).min(1),
});
export const TemperatureBody = z.object({ readingC: z.number().min(-60).max(60), recordedAt: z.string().datetime().optional() });

/** Visibility helper: restricts read queries to locations the user may see. */
function scope(ctx: AuthContext, perm: string) {
  const locs = ctx.locationsFor(perm);
  if (locs && !locs.length) throw forbidden(`Missing permission ${perm}`);
  return locs; // null = all
}

@Injectable()
export class InventoryService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly ledger: LedgerService, private readonly notify: NotificationsService) {}

  balances(ctx: AuthContext, f: { locationId?: string; productId?: string; status?: string }) {
    const locs = scope(ctx, 'inventory.read');
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT sb.location_id, l.code AS location_code, sb.storage_location_id, sl.code AS storage_code, sl.kind AS storage_kind,
              sb.product_id, p.sku, p.name, sb.batch_id, b.batch_no, b.expiry_date::text, sb.status, sb.quantity, sb.reserved,
              (sb.quantity - sb.reserved) AS available, b.unit_cost, round(sb.quantity * b.unit_cost, 2) AS value
         FROM stock_balances sb JOIN locations l ON l.id = sb.location_id JOIN storage_locations sl ON sl.id = sb.storage_location_id
         JOIN products p ON p.id = sb.product_id JOIN batches b ON b.id = sb.batch_id
        WHERE sb.quantity > 0 AND ($1::uuid IS NULL OR sb.location_id = $1) AND ($2::uuid IS NULL OR sb.product_id = $2)
          AND ($3::text IS NULL OR sb.status = $3) AND ($4::uuid[] IS NULL OR sb.location_id = ANY($4))
        ORDER BY l.code, p.name, b.expiry_date NULLS LAST`, [f.locationId ?? null, f.productId ?? null, f.status ?? null, locs])).rows);
  }

  /** Product-level summary per location: on hand, reserved, in transit, damaged. */
  summary(ctx: AuthContext, productId: string) {
    scope(ctx, 'inventory.read');
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT l.id AS location_id, l.code, l.type,
              sum(sb.quantity) FILTER (WHERE sb.status = 'AVAILABLE') AS on_hand,
              sum(sb.reserved) AS reserved,
              sum(sb.quantity - sb.reserved) FILTER (WHERE sb.status = 'AVAILABLE') AS available,
              sum(sb.quantity) FILTER (WHERE sb.status = 'IN_TRANSIT') AS in_transit,
              sum(sb.quantity) FILTER (WHERE sb.status IN ('DAMAGED','QUARANTINE','EXPIRED')) AS blocked,
              sum(sb.quantity) FILTER (WHERE sb.status = 'LOST') AS lost
         FROM stock_balances sb JOIN locations l ON l.id = sb.location_id
        WHERE sb.product_id = $1 GROUP BY l.id ORDER BY l.code`, [productId])).rows);
  }

  ledgerEntries(ctx: AuthContext, f: { productId?: string; locationId?: string; refId?: string; limit?: number }) {
    const locs = scope(ctx, 'inventory.read');
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT il.id, il.created_at, il.movement_type, il.movement_id, p.sku, p.name, b.batch_no, l.code AS location_code, sl.code AS storage_code,
              il.status, il.qty_delta, il.balance_after, il.unit_cost, cl.code AS counterpart_code, il.ref_type, il.ref_id, u.username AS user, il.reason
         FROM inventory_ledger il JOIN products p ON p.id = il.product_id JOIN batches b ON b.id = il.batch_id
         JOIN locations l ON l.id = il.location_id JOIN storage_locations sl ON sl.id = il.storage_location_id
         LEFT JOIN locations cl ON cl.id = il.counterpart_location_id JOIN users u ON u.id = il.user_id
        WHERE ($1::uuid IS NULL OR il.product_id = $1) AND ($2::uuid IS NULL OR il.location_id = $2) AND ($3::uuid IS NULL OR il.ref_id = $3)
          AND ($4::uuid[] IS NULL OR il.location_id = ANY($4))
        ORDER BY il.id DESC LIMIT $5`, [f.productId ?? null, f.locationId ?? null, f.refId ?? null, locs, Math.min(f.limit ?? 200, 1000)])).rows);
  }

  /**
   * "Where is it?" search for staff: finds a product by name/SKU/barcode and
   * returns exact rack/freezer positions with batches in FEFO picking order.
   */
  locate(ctx: AuthContext, q: string, locationId?: string) {
    const locs = scope(ctx, 'inventory.read');
    if (!q || q.trim().length < 2) throw badRequest('QUERY_TOO_SHORT', 'Enter at least 2 characters');
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `SELECT p.id AS product_id, p.sku, p.name, p.variant_attributes, l.code AS location_code, sl.id AS storage_location_id, sl.code AS storage_code,
                sl.name AS storage_name, sl.kind, sl.allocation_note, b.batch_no, b.expiry_date::text AS expiry_date, sb.status,
                sb.quantity, sb.reserved, (sb.expiry_rank) AS pick_sequence
           FROM (SELECT sb.*, row_number() OVER (PARTITION BY sb.product_id, sb.location_id ORDER BY b2.expiry_date NULLS LAST, b2.received_at) AS expiry_rank
                   FROM stock_balances sb JOIN batches b2 ON b2.id = sb.batch_id WHERE sb.quantity > 0 AND sb.status = 'AVAILABLE') sb
           JOIN products p ON p.id = sb.product_id JOIN batches b ON b.id = sb.batch_id
           JOIN storage_locations sl ON sl.id = sb.storage_location_id JOIN locations l ON l.id = sb.location_id
          WHERE (lower(p.name) LIKE '%' || lower($1) || '%' OR p.sku = $1 OR p.variant_attributes::text ILIKE '%' || $1 || '%'
                 OR EXISTS (SELECT 1 FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.barcode = $1))
            AND ($2::uuid IS NULL OR sb.location_id = $2) AND ($3::uuid[] IS NULL OR sb.location_id = ANY($3))
          ORDER BY p.name, l.code, pick_sequence LIMIT 200`, [q.trim(), locationId ?? null, locs]);
      return r.rows;
    });
  }

  storageContents(ctx: AuthContext, storageLocationId: string) {
    scope(ctx, 'inventory.read');
    return this.db.tx(ctx.orgId, async (db) => {
      const sl = (await db.query('SELECT * FROM storage_locations WHERE id = $1', [storageLocationId])).rows[0];
      if (!sl) throw notFound('Storage location');
      if (!ctx.has('inventory.read', sl.location_id)) throw forbidden();
      const items = (await db.query(
        `SELECT p.sku, p.name, p.variant_attributes, b.batch_no, b.expiry_date::text, sb.status, sb.quantity, sb.reserved
           FROM stock_balances sb JOIN products p ON p.id = sb.product_id JOIN batches b ON b.id = sb.batch_id
          WHERE sb.storage_location_id = $1 AND sb.quantity > 0 ORDER BY b.expiry_date NULLS LAST, p.name`, [storageLocationId])).rows;
      const used = items.reduce((a, i) => a.add(d(i.quantity)), d(0));
      const temps = (await db.query(
        `SELECT reading_c, source, recorded_at FROM temperature_readings WHERE storage_location_id = $1 ORDER BY recorded_at DESC LIMIT 20`, [storageLocationId])).rows;
      return {
        storage: { id: sl.id, code: sl.code, name: sl.name, kind: sl.kind, allocationNote: sl.allocation_note, qrPayload: sl.qr_payload,
          capacityUnits: sl.capacity_units, usedUnits: used.toFixed(3), tempRange: [sl.temp_min_c, sl.temp_max_c] },
        items,
        // Only real sensor/manual readings are shown. Empty means no readings have been recorded.
        temperatureReadings: temps,
      };
    });
  }

  relocate(ctx: AuthContext, b: z.infer<typeof RelocateBody>) {
    ctx.require('inventory.move', b.locationId);
    if (b.fromStorageLocationId === b.toStorageLocationId) throw badRequest('SAME_LOCATION', 'Source and destination are the same');
    return this.db.tx(ctx.orgId, async (db) => {
      await assertStorageInLocation(db, b.fromStorageLocationId, b.locationId);
      await assertStorageInLocation(db, b.toStorageLocationId, b.locationId);
      const batch = (await db.query('SELECT unit_cost, product_id FROM batches WHERE id = $1', [b.batchId])).rows[0];
      if (!batch || batch.product_id !== b.productId) throw notFound('Batch');
      await this.checkCapacity(db, b.toStorageLocationId, b.quantity);
      const common = { locationId: b.locationId, batchId: b.batchId, status: b.status as StockStatus, productId: b.productId, unitCost: batch.unit_cost };
      const id = await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'RELOCATE', refType: 'RELOCATION', refId: b.batchId, reason: 'rack/freezer relocation' }, [
        { ...common, storageLocationId: b.fromStorageLocationId, qtyDelta: d(b.quantity).neg().toFixed(3) },
        { ...common, storageLocationId: b.toStorageLocationId, qtyDelta: d(b.quantity).toFixed(3) },
      ]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'stock.relocate', entityType: 'movement', entityId: id, data: b });
      return { movementId: id };
    });
  }

  private async checkCapacity(db: any, storageLocationId: string, addQty: string) {
    const r = await db.query(
      `SELECT sl.capacity_units, COALESCE(sum(sb.quantity),0) AS used FROM storage_locations sl
         LEFT JOIN stock_balances sb ON sb.storage_location_id = sl.id WHERE sl.id = $1 GROUP BY sl.id`, [storageLocationId]);
    const row = r.rows[0];
    if (row?.capacity_units && d(row.used).add(d(addQty)).gt(d(row.capacity_units))) {
      throw conflict('CAPACITY_EXCEEDED', 'Destination storage capacity would be exceeded', { capacity: row.capacity_units, used: row.used });
    }
  }

  /** Adjustments never post directly: they create an approval request decided by someone else. */
  requestAdjustment(ctx: AuthContext, b: z.infer<typeof AdjustmentBody>) {
    ctx.require('inventory.adjust.request', b.locationId);
    return this.db.tx(ctx.orgId, async (db) => {
      for (const l of b.lines) await assertStorageInLocation(db, l.storageLocationId, b.locationId);
      const r = await db.query(
        `INSERT INTO approval_requests (org_id, kind, ref_type, location_id, payload, requested_by)
         VALUES ($1,'STOCK_ADJUSTMENT','ADJUSTMENT',$2,$3,$4) RETURNING id`, [ctx.orgId, b.locationId, b, ctx.userId]);
      await this.notify.create(db, ctx.orgId, { permission: 'inventory.adjust.approve', severity: 'WARNING', title: 'Stock adjustment awaiting approval', body: b.reason, refType: 'APPROVAL', refId: r.rows[0].id });
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'adjustment.request', entityType: 'approval_request', entityId: r.rows[0].id, data: b });
      return { approvalRequestId: r.rows[0].id, status: 'PENDING' };
    });
  }

  async executeAdjustment(db: any, ctx: AuthContext, requestId: string, payload: z.infer<typeof AdjustmentBody>) {
    const legs = [];
    for (const l of payload.lines) {
      const batch = (await db.query('SELECT unit_cost, product_id FROM batches WHERE id = $1', [l.batchId])).rows[0];
      if (!batch || batch.product_id !== l.productId) throw notFound('Batch');
      await getProduct(db, l.productId);
      legs.push({ locationId: payload.locationId, storageLocationId: l.storageLocationId, batchId: l.batchId, status: l.status as StockStatus, productId: l.productId, qtyDelta: d(l.qtyDelta).toFixed(3), unitCost: batch.unit_cost });
    }
    return this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'ADJUSTMENT', refType: 'APPROVAL', refId: requestId, reason: payload.reason }, legs);
  }

  /** Manual freezer reading by an authorised person. Values are never generated by the system. */
  recordTemperature(ctx: AuthContext, storageLocationId: string, b: z.infer<typeof TemperatureBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const sl = (await db.query('SELECT * FROM storage_locations WHERE id = $1', [storageLocationId])).rows[0];
      if (!sl) throw notFound('Storage location');
      ctx.require('inventory.temperature.record', sl.location_id);
      const at = b.recordedAt ?? new Date().toISOString();
      if (new Date(at).getTime() > Date.now() + 5 * 60_000) throw badRequest('FUTURE_READING', 'Reading time cannot be in the future');
      await db.query(
        `INSERT INTO temperature_readings (org_id, storage_location_id, reading_c, source, recorded_by, recorded_at) VALUES ($1,$2,$3,'MANUAL',$4,$5)`,
        [ctx.orgId, storageLocationId, b.readingC, ctx.userId, at]);
      const min = sl.temp_min_c != null ? Number(sl.temp_min_c) : null, max = sl.temp_max_c != null ? Number(sl.temp_max_c) : null;
      const excursion = (min != null && b.readingC < min) || (max != null && b.readingC > max);
      if (excursion) {
        await this.notify.create(db, ctx.orgId, { permission: 'inventory.read', severity: 'CRITICAL', title: `Temperature excursion at ${sl.code}`,
          body: `${b.readingC}°C recorded (allowed ${min ?? '-'} to ${max ?? '-'}°C)`, refType: 'STORAGE_LOCATION', refId: storageLocationId });
      }
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'temperature.record', entityType: 'storage_location', entityId: storageLocationId, data: { readingC: b.readingC, at, excursion } });
      return { excursion };
    });
  }

  /** Moves expired AVAILABLE stock at a location to EXPIRED status so it cannot be sold or transferred. */
  quarantineExpired(ctx: AuthContext, locationId: string, asOf: string) {
    ctx.require('inventory.adjust.approve', locationId);
    return this.db.tx(ctx.orgId, async (db) => {
      const rows = (await db.query(
        `SELECT sb.*, b.unit_cost FROM stock_balances sb JOIN batches b ON b.id = sb.batch_id
          WHERE sb.location_id = $1 AND sb.status = 'AVAILABLE' AND sb.quantity > sb.reserved AND b.expiry_date < $2 FOR UPDATE OF sb`, [locationId, asOf])).rows;
      if (!rows.length) return { moved: 0 };
      const legs = rows.flatMap((r) => {
        const q = d(r.quantity).sub(d(r.reserved)).toFixed(3);
        const k = { locationId, storageLocationId: r.storage_location_id, batchId: r.batch_id, productId: r.product_id, unitCost: r.unit_cost };
        return [{ ...k, status: 'AVAILABLE' as StockStatus, qtyDelta: `-${q}` }, { ...k, status: 'EXPIRED' as StockStatus, qtyDelta: q }];
      });
      const id = await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'STATUS_CHANGE', refType: 'EXPIRY_SWEEP', refId: locationId, reason: `expired before ${asOf}` }, legs);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'stock.expire_sweep', entityType: 'location', entityId: locationId, data: { asOf, rows: rows.length, movementId: id } });
      return { moved: rows.length };
    });
  }
}
