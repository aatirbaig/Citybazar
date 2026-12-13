import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { d, qtyStr, DomainError, BatchStock, allocateFefo, FefoResult } from '@cbos/domain';
import { Db } from '../db/db.service';
import { toHttp } from '../common/errors';

export type StockStatus = 'AVAILABLE' | 'QUARANTINE' | 'DAMAGED' | 'EXPIRED' | 'IN_TRANSIT' | 'LOST';
export type MovementType =
  | 'OPENING' | 'GRN_RECEIPT' | 'PUTAWAY' | 'RELOCATE' | 'SALE' | 'SALE_RETURN' | 'TRANSFER_DISPATCH'
  | 'TRANSFER_RECEIPT' | 'TRANSIT_SHORTAGE' | 'DISCREPANCY_RESOLUTION' | 'ADJUSTMENT' | 'STATUS_CHANGE'
  | 'PURCHASE_RETURN' | 'SYNC_SHORTFALL';

export interface StockKey {
  locationId: string;
  storageLocationId: string;
  batchId: string;
  status: StockStatus;
}

export interface Leg extends StockKey {
  productId: string;
  /** signed quantity in base units */
  qtyDelta: string;
  unitCost: string;
  counterpartLocationId?: string | null;
  refLineId?: string | null;
}

export interface MovementHeader {
  orgId: string;
  userId: string;
  movementType: MovementType;
  refType: string;
  refId: string;
  reason?: string | null;
}

export interface AvailableRow extends BatchStock {
  storageLocationId: string;
  storageCode: string;
  unitCost: string;
}

/**
 * The only code path that changes stock. Each leg updates stock_balances
 * atomically (CHECK quantity >= 0 makes negative stock impossible, even under
 * concurrency) and appends an immutable ledger row with the resulting balance.
 */
@Injectable()
export class LedgerService {
  async post(db: Db, h: MovementHeader, legs: Leg[]): Promise<string> {
    const movementId = randomUUID();
    const sorted = [...legs].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
    for (const leg of sorted) {
      if (d(leg.qtyDelta).isZero()) continue;
      let balanceAfter: string;
      try {
        await db.query('SAVEPOINT leg');
        // Decrements are plain UPDATEs (CHECK quantity >= 0 rejects overdraws atomically);
        // a missing row means there is no stock at all. Increments upsert.
        const r = d(leg.qtyDelta).lt(0)
          ? await db.query(
            `UPDATE stock_balances SET quantity = quantity + $5, updated_at = now()
              WHERE location_id = $1 AND storage_location_id = $2 AND batch_id = $3 AND status = $4 AND product_id = $6
              RETURNING quantity`,
            [leg.locationId, leg.storageLocationId, leg.batchId, leg.status, leg.qtyDelta, leg.productId])
          : await db.query(
            `INSERT INTO stock_balances (org_id, location_id, storage_location_id, product_id, batch_id, status, quantity)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (location_id, storage_location_id, batch_id, status)
             DO UPDATE SET quantity = stock_balances.quantity + EXCLUDED.quantity, updated_at = now()
             RETURNING quantity`,
            [h.orgId, leg.locationId, leg.storageLocationId, leg.productId, leg.batchId, leg.status, leg.qtyDelta]);
        if (!r.rowCount) throw Object.assign(new Error('no stock row'), { code: '23514', constraint: 'stock_balances_quantity_check' });
        await db.query('RELEASE SAVEPOINT leg');
        balanceAfter = r.rows[0].quantity;
      } catch (e) {
        await db.query('ROLLBACK TO SAVEPOINT leg');
        if (toHttp(e).body.error.code === 'INSUFFICIENT_STOCK') {
          throw new DomainError('INSUFFICIENT_STOCK', 'Insufficient stock for this movement', { batchId: leg.batchId, locationId: leg.locationId, status: leg.status, qtyDelta: leg.qtyDelta });
        }
        throw e;
      }
      await db.query(
        `INSERT INTO inventory_ledger (org_id, movement_id, movement_type, product_id, batch_id, location_id, storage_location_id,
           status, qty_delta, balance_after, unit_cost, counterpart_location_id, ref_type, ref_id, ref_line_id, user_id, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [h.orgId, movementId, h.movementType, leg.productId, leg.batchId, leg.locationId, leg.storageLocationId, leg.status,
          qtyStr(leg.qtyDelta), balanceAfter, leg.unitCost, leg.counterpartLocationId ?? null, h.refType, h.refId,
          leg.refLineId ?? null, h.userId, h.reason ?? null]);
    }
    return movementId;
  }

  /** Locks and returns sellable/transferable stock of a product at a location (net of reservations). */
  async lockAvailable(db: Db, locationId: string, productId: string): Promise<AvailableRow[]> {
    const r = await db.query(
      `SELECT sb.batch_id, sb.storage_location_id, sl.code AS storage_code, (sb.quantity - sb.reserved) AS available,
              b.expiry_date::text AS expiry_date, b.received_at, b.unit_cost
         FROM stock_balances sb
         JOIN batches b ON b.id = sb.batch_id
         JOIN storage_locations sl ON sl.id = sb.storage_location_id
        WHERE sb.location_id = $1 AND sb.product_id = $2 AND sb.status = 'AVAILABLE' AND sb.quantity > sb.reserved
        ORDER BY sb.batch_id, sb.storage_location_id
        FOR UPDATE OF sb`, [locationId, productId]);
    return r.rows.map((x) => ({
      batchId: `${x.batch_id}|${x.storage_location_id}`,
      expiryDate: x.expiry_date,
      receivedAt: new Date(x.received_at).toISOString(),
      available: x.available,
      storageLocationId: x.storage_location_id,
      storageCode: x.storage_code,
      unitCost: x.unit_cost,
    }));
  }

  /** FEFO allocation across batches and storage locations. */
  async allocate(db: Db, locationId: string, productId: string, qtyBase: string, asOf: string, allowPartial = false) {
    const rows = await this.lockAvailable(db, locationId, productId);
    const res: FefoResult = allocateFefo(rows, qtyBase, { asOf, allowPartial });
    const byKey = new Map(rows.map((r) => [r.batchId, r]));
    return {
      shortfall: res.shortfall,
      allocations: res.allocations.map((a) => {
        const row = byKey.get(a.batchId)!;
        return { batchId: a.batchId.split('|')[0], storageLocationId: row.storageLocationId, storageCode: row.storageCode, quantity: a.quantity.toFixed(3), unitCost: row.unitCost, expiryDate: a.expiryDate };
      }),
    };
  }

  async reserve(db: Db, orgId: string, userId: string, key: StockKey, qty: string, ref: { refType: string; refId: string; refLineId?: string }) {
    await db.query(
      `UPDATE stock_balances SET reserved = reserved + $5, updated_at = now()
        WHERE location_id = $1 AND storage_location_id = $2 AND batch_id = $3 AND status = $4`,
      [key.locationId, key.storageLocationId, key.batchId, key.status, qty]);
    await db.query(
      `INSERT INTO stock_reservations (org_id, location_id, storage_location_id, batch_id, quantity, ref_type, ref_id, ref_line_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [orgId, key.locationId, key.storageLocationId, key.batchId, qty, ref.refType, ref.refId, ref.refLineId ?? null, userId]);
  }

  /** Releases all active reservations of a reference (state CONSUMED or RELEASED). */
  async releaseReservations(db: Db, refType: string, refId: string, state: 'CONSUMED' | 'RELEASED') {
    const r = await db.query(
      `UPDATE stock_reservations SET state = $3 WHERE ref_type = $1 AND ref_id = $2 AND state = 'ACTIVE'
       RETURNING location_id, storage_location_id, batch_id, quantity`, [refType, refId, state]);
    for (const x of r.rows) {
      await db.query(
        `UPDATE stock_balances SET reserved = reserved - $4, updated_at = now()
          WHERE location_id = $1 AND storage_location_id = $2 AND batch_id = $3 AND status = 'AVAILABLE'`,
        [x.location_id, x.storage_location_id, x.batch_id, x.quantity]);
    }
  }
}

function keyOf(k: StockKey) {
  return `${k.locationId}|${k.storageLocationId}|${k.batchId}|${k.status}`;
}
