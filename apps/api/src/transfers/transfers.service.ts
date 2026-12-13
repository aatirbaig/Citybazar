import { Injectable } from '@nestjs/common';
import { d, qty, money, reconcileTransfer, toBaseQty, fromBaseQty } from '@cbos/domain';
import { DbService, Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { LedgerService, Leg } from '../inventory/ledger.service';
import { PostingService } from '../accounting/posting.service';
import { NotificationsService } from '../approvals/notifications.service';
import { assertStorageInLocation, getDefaultStorage, getLocation, getProduct, getSystemLocation, today } from '../common/lookups';
import { nextDocNo } from '../common/sequences';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { z, uuid, positiveDecimal, nonNegDecimal } from '../common/validation';

export const CreateTransferBody = z.object({
  fromLocationId: uuid, toLocationId: uuid, notes: z.string().optional(),
  items: z.array(z.object({ productId: uuid, uomCode: z.string(), quantity: positiveDecimal })).min(1),
});
export const DispatchBody = z.object({
  vehicleId: uuid, driverId: uuid, loadedByUserId: uuid.optional(), driverAckName: z.string().min(2), sealNo: z.string().optional(),
  packageCount: z.number().int().min(0),
  lines: z.array(z.object({ lineId: uuid, dispatchedQty: nonNegDecimal })).min(1),
});
export const ReceiveBody = z.object({
  packageCount: z.number().int().min(0), sealIntact: z.boolean().optional(), driverAckName: z.string().min(2), notes: z.string().optional(),
  lines: z.array(z.object({ lineId: uuid, receivedGoodQty: nonNegDecimal, receivedDamagedQty: nonNegDecimal.default('0'), storageLocationId: uuid.optional() })).min(1),
});
export const ResolveBody = z.object({
  resolution: z.enum(['FOUND_AT_DESTINATION', 'RETURNED_TO_SOURCE', 'WRITTEN_OFF', 'RECOVERED_FROM_RESPONSIBLE', 'ACCEPTED']),
  notes: z.string().min(10, 'Explain the resolution (at least 10 characters)'),
  storageLocationId: uuid.optional(),
  evidence: z.array(z.object({ type: z.enum(['CCTV_CLIP', 'PHOTO', 'DOCUMENT', 'GPS_TRACE']), ref: z.string().min(1), note: z.string().optional() })).default([]),
});

type TransferRow = Record<string, any>;

/**
 * Stock transfer custody chain:
 * REQUESTED -> APPROVED -> PICKED -> DISPATCHED -> RECEIVED | DISCREPANCY -> CLOSED
 *
 * Dispatched stock moves to the TRANSIT location (status IN_TRANSIT) and only
 * leaves it when the destination counts it in. Anything not received stays in
 * transit as an OPEN discrepancy until a manager resolves it; the transfer
 * cannot be closed while a discrepancy is open.
 */
@Injectable()
export class TransfersService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly ledger: LedgerService,
    private readonly posting: PostingService, private readonly notify: NotificationsService) {}

  private log(db: Db, ctx: AuthContext, action: string, id: string, data: Record<string, unknown> = {}) {
    return this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action, entityType: 'transfer', entityId: id, data, ip: ctx.ip });
  }

  private async lock(db: Db, id: string): Promise<TransferRow> {
    const t = (await db.query('SELECT * FROM transfer_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!t) throw notFound('Transfer');
    return t;
  }

  private expect(t: TransferRow, ...states: string[]) {
    if (!states.includes(t.status)) throw conflict('INVALID_STATE', `Transfer ${t.transfer_no} is ${t.status}; expected ${states.join(' or ')}`);
  }

  private async sod(db: Db, orgId: string): Promise<boolean> {
    const r = await db.query("SELECT coalesce((settings->>'separationOfDuties')::boolean, true) AS sod FROM organisations WHERE id = $1", [orgId]);
    return r.rows[0]?.sod ?? true;
  }

  create(ctx: AuthContext, b: z.infer<typeof CreateTransferBody>) {
    if (!ctx.has('transfer.request', b.fromLocationId) && !ctx.has('transfer.request', b.toLocationId)) throw forbidden('Missing permission transfer.request');
    if (b.fromLocationId === b.toLocationId) throw badRequest('SAME_LOCATION', 'Source and destination must differ');
    return this.db.tx(ctx.orgId, async (db) => {
      const [from, to] = [await getLocation(db, b.fromLocationId), await getLocation(db, b.toLocationId)];
      for (const l of [from, to]) if (!['STORE', 'WAREHOUSE'].includes(l.type)) throw badRequest('INVALID_LOCATION', `${l.code} cannot send or receive transfers`);
      const no = await nextDocNo(db, ctx.orgId, 'TRF', 'TRF-');
      const t = await db.query(
        `INSERT INTO transfer_orders (org_id, transfer_no, from_location_id, to_location_id, status, notes, requested_by)
         VALUES ($1,$2,$3,$4,'REQUESTED',$5,$6) RETURNING id`, [ctx.orgId, no, b.fromLocationId, b.toLocationId, b.notes ?? null, ctx.userId]);
      for (const it of b.items) {
        const p = await getProduct(db, it.productId);
        await db.query(
          `INSERT INTO transfer_items (org_id, transfer_id, product_id, uom_code, requested_qty, requested_qty_base) VALUES ($1,$2,$3,$4,$5,$6)`,
          [ctx.orgId, t.rows[0].id, p.id, it.uomCode, it.quantity, toBaseQty(p.units, it.uomCode, it.quantity).toFixed(3)]);
      }
      await this.log(db, ctx, 'transfer.request', t.rows[0].id, { transferNo: no, from: from.code, to: to.code, items: b.items });
      await this.notify.create(db, ctx.orgId, { permission: 'transfer.approve', severity: 'INFO', title: `Transfer ${no} awaiting approval`, body: `${from.code} → ${to.code}`, refType: 'TRANSFER', refId: t.rows[0].id });
      return this.detailIn(db, t.rows[0].id);
    });
  }

  approve(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.approve', t.from_location_id);
      this.expect(t, 'REQUESTED');
      if ((await this.sod(db, ctx.orgId)) && t.requested_by === ctx.userId) throw conflict('SELF_APPROVAL', 'The requester cannot approve their own transfer');
      await db.query(`UPDATE transfer_orders SET status = 'APPROVED', approved_by = $2, approved_at = now(), version = version + 1 WHERE id = $1`, [id, ctx.userId]);
      await this.log(db, ctx, 'transfer.approve', id);
      return this.detailIn(db, id);
    });
  }

  /** FEFO picking: reserves batches and returns a picking list ordered by rack/freezer. */
  pick(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.dispatch', t.from_location_id);
      this.expect(t, 'APPROVED');
      const items = (await db.query('SELECT * FROM transfer_items WHERE transfer_id = $1 ORDER BY id', [id])).rows;
      for (const it of items) {
        const alloc = await this.ledger.allocate(db, t.from_location_id, it.product_id, it.requested_qty_base, today());
        for (const a of alloc.allocations) {
          const line = await db.query(
            `INSERT INTO transfer_lines (org_id, transfer_id, transfer_item_id, product_id, batch_id, from_storage_location_id, unit_cost, picked_qty_base)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [ctx.orgId, id, it.id, it.product_id, a.batchId, a.storageLocationId, a.unitCost, a.quantity]);
          await this.ledger.reserve(db, ctx.orgId, ctx.userId, { locationId: t.from_location_id, storageLocationId: a.storageLocationId, batchId: a.batchId, status: 'AVAILABLE' }, a.quantity,
            { refType: 'TRANSFER', refId: id, refLineId: line.rows[0].id });
        }
      }
      await db.query(`UPDATE transfer_orders SET status = 'PICKED', picked_by = $2, picked_at = now(), version = version + 1 WHERE id = $1`, [id, ctx.userId]);
      await this.log(db, ctx, 'transfer.pick', id);
      return this.detailIn(db, id);
    });
  }

  /**
   * Dispatch: loader-verified quantities leave the source and enter TRANSIT custody,
   * with vehicle, driver acknowledgement, seal and trip manifest recorded.
   */
  dispatch(ctx: AuthContext, id: string, b: z.infer<typeof DispatchBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.dispatch', t.from_location_id);
      this.expect(t, 'PICKED');
      const lines = (await db.query('SELECT * FROM transfer_lines WHERE transfer_id = $1', [id])).rows;
      const byId = new Map(lines.map((l) => [l.id, l]));
      if (b.lines.length !== lines.length || b.lines.some((l) => !byId.has(l.lineId))) {
        throw badRequest('LINES_MISMATCH', 'Every picked line must be counted at dispatch exactly once');
      }
      for (const [k, tbl] of [[b.vehicleId, 'vehicles'], [b.driverId, 'drivers']] as const) {
        if (!(await db.query(`SELECT 1 FROM ${tbl} WHERE id = $1 AND is_active`, [k])).rowCount) throw notFound(tbl === 'vehicles' ? 'Vehicle' : 'Driver');
      }
      await this.ledger.releaseReservations(db, 'TRANSFER', id, 'CONSUMED');
      const transit = await getSystemLocation(db, 'TRANSIT');
      const legs: Leg[] = [];
      for (const l of b.lines) {
        const row = byId.get(l.lineId)!;
        const q = qty(l.dispatchedQty);
        if (q.gt(d(row.picked_qty_base))) throw badRequest('OVER_DISPATCH', 'Dispatched quantity cannot exceed picked quantity');
        await db.query('UPDATE transfer_lines SET dispatched_qty_base = $2 WHERE id = $1', [row.id, q.toFixed(3)]);
        if (q.isZero()) continue;
        const base = { productId: row.product_id, batchId: row.batch_id, unitCost: row.unit_cost, refLineId: row.id };
        legs.push({ ...base, locationId: t.from_location_id, storageLocationId: row.from_storage_location_id, status: 'AVAILABLE', qtyDelta: q.neg().toFixed(3), counterpartLocationId: transit.id });
        legs.push({ ...base, locationId: transit.id, storageLocationId: transit.storageId, status: 'IN_TRANSIT', qtyDelta: q.toFixed(3), counterpartLocationId: t.from_location_id });
      }
      if (!legs.length) throw badRequest('NOTHING_DISPATCHED', 'At least one line must have a dispatched quantity');
      await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'TRANSFER_DISPATCH', refType: 'TRANSFER', refId: id }, legs);
      const tripNo = await nextDocNo(db, ctx.orgId, 'TRIP', 'TRIP-');
      await db.query(
        `INSERT INTO transfer_dispatches (org_id, transfer_id, trip_no, vehicle_id, driver_id, loaded_by, dispatched_by, driver_ack_name, seal_no, package_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [ctx.orgId, id, tripNo, b.vehicleId, b.driverId, b.loadedByUserId ?? ctx.userId, ctx.userId, b.driverAckName, b.sealNo ?? null, b.packageCount]);
      await db.query(`UPDATE transfer_orders SET status = 'DISPATCHED', version = version + 1 WHERE id = $1`, [id]);
      await this.log(db, ctx, 'transfer.dispatch', id, { tripNo, vehicleId: b.vehicleId, driverId: b.driverId, driverAck: b.driverAckName, sealNo: b.sealNo, packageCount: b.packageCount, lines: b.lines });
      return this.detailIn(db, id);
    });
  }

  /**
   * Destination receiving with blind counts, followed by automatic reconciliation.
   * Shortages stay in TRANSIT and raise discrepancies, investigation tasks and
   * critical notifications; they are valued at verified batch cost.
   */
  receive(ctx: AuthContext, id: string, b: z.infer<typeof ReceiveBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.receive', t.to_location_id);
      this.expect(t, 'DISPATCHED');
      const disp = (await db.query('SELECT * FROM transfer_dispatches WHERE transfer_id = $1', [id])).rows[0];
      if ((await this.sod(db, ctx.orgId)) && (disp.dispatched_by === ctx.userId || disp.loaded_by === ctx.userId)) {
        throw conflict('SEPARATION_OF_DUTIES', 'The person who loaded or dispatched goods cannot receive them');
      }
      const lines = (await db.query('SELECT * FROM transfer_lines WHERE transfer_id = $1 AND dispatched_qty_base > 0', [id])).rows;
      const byId = new Map(lines.map((l) => [l.id, l]));
      if (b.lines.length !== lines.length || b.lines.some((l) => !byId.has(l.lineId)) || new Set(b.lines.map((l) => l.lineId)).size !== lines.length) {
        throw badRequest('LINES_MISMATCH', 'Every dispatched line must be counted at receipt exactly once');
      }
      const transit = await getSystemLocation(db, 'TRANSIT');
      const defaultStorage = await getDefaultStorage(db, t.to_location_id);
      const legs: Leg[] = [];
      const counts = [];
      for (const l of b.lines) {
        const row = byId.get(l.lineId)!;
        const storage = l.storageLocationId ?? defaultStorage;
        if (l.storageLocationId) await assertStorageInLocation(db, storage, t.to_location_id);
        const good = qty(l.receivedGoodQty), damaged = qty(l.receivedDamagedQty), dispatched = d(row.dispatched_qty_base);
        const received = good.add(damaged);
        const fromTransit = received.gt(dispatched) ? dispatched : received; // never take more out of transit than was put in
        const excess = received.sub(fromTransit);
        await db.query('UPDATE transfer_lines SET received_good_qty_base = $2, received_damaged_qty_base = $3, to_storage_location_id = $4 WHERE id = $1',
          [row.id, good.toFixed(3), damaged.toFixed(3), storage]);
        const base = { productId: row.product_id, batchId: row.batch_id, unitCost: row.unit_cost, refLineId: row.id };
        if (fromTransit.gt(0)) legs.push({ ...base, locationId: transit.id, storageLocationId: transit.storageId, status: 'IN_TRANSIT', qtyDelta: fromTransit.neg().toFixed(3), counterpartLocationId: t.to_location_id });
        // damaged units are booked into DAMAGED status first; good units fill the rest
        const damagedIn = damaged.gt(fromTransit) ? fromTransit : damaged;
        const goodIn = fromTransit.sub(damagedIn);
        if (goodIn.gt(0)) legs.push({ ...base, locationId: t.to_location_id, storageLocationId: storage, status: 'AVAILABLE', qtyDelta: goodIn.toFixed(3), counterpartLocationId: transit.id });
        if (damagedIn.gt(0)) legs.push({ ...base, locationId: t.to_location_id, storageLocationId: storage, status: 'DAMAGED', qtyDelta: damagedIn.toFixed(3), counterpartLocationId: transit.id });
        // excess over dispatch is held in QUARANTINE until a manager accepts it
        if (excess.gt(0)) legs.push({ ...base, locationId: t.to_location_id, storageLocationId: storage, status: 'QUARANTINE', qtyDelta: excess.toFixed(3), counterpartLocationId: transit.id });
        counts.push({ transferItemId: row.id, productId: row.product_id, batchId: row.batch_id, dispatchedQty: row.dispatched_qty_base, receivedGoodQty: good.toFixed(3), receivedDamagedQty: damaged.toFixed(3), unitCost: row.unit_cost });
      }
      if (legs.length) await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'TRANSFER_RECEIPT', refType: 'TRANSFER', refId: id }, legs);
      await db.query(
        `INSERT INTO transfer_receipts (org_id, transfer_id, received_by, package_count, seal_intact, driver_ack_name, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ctx.orgId, id, ctx.userId, b.packageCount, b.sealIntact ?? null, b.driverAckName, b.notes ?? null]);

      const rec = reconcileTransfer(counts);
      const discrepancies = [];
      const shortItems = new Set<string>();
      for (const line of rec.lines) {
        const kinds: Array<[string, typeof line.shortageQty, typeof line.shortageValue]> = [];
        if (line.shortageQty.gt(0)) kinds.push(['TRANSFER_SHORTAGE', line.shortageQty, line.shortageValue]);
        if (line.excessQty.gt(0)) kinds.push(['TRANSFER_EXCESS', line.excessQty, money(line.excessQty.mul(d(byId.get(line.transferItemId)!.unit_cost)))]);
        if (line.damagedQty.gt(0)) kinds.push(['TRANSFER_DAMAGE', line.damagedQty, line.damagedValue]);
        for (const [kind, q, value] of kinds) {
          const no = await nextDocNo(db, ctx.orgId, 'DSC', 'DSC-');
          const r = await db.query(
            `INSERT INTO discrepancies (org_id, discrepancy_no, kind, ref_type, ref_id, ref_line_id, product_id, batch_id, quantity, value)
             VALUES ($1,$2,$3,'TRANSFER',$4,$5,$6,$7,$8,$9) RETURNING id`,
            [ctx.orgId, no, kind, id, line.transferItemId, line.productId, line.batchId, q.toFixed(3), value.toFixed(2)]);
          discrepancies.push({ id: r.rows[0].id, discrepancyNo: no, kind, quantity: q.toFixed(3), value: value.toFixed(2) });
          if (kind === 'TRANSFER_SHORTAGE') shortItems.add(byId.get(line.transferItemId)!.transfer_item_id);
        }
      }
      // One investigation task and one alert per product line, expressed in the unit the transfer was raised in.
      for (const itemId of shortItems) {
        const item = (await db.query('SELECT * FROM transfer_items WHERE id = $1', [itemId])).rows[0];
        const p = await getProduct(db, item.product_id);
        const itemLines = rec.lines.filter((l) => byId.get(l.transferItemId)!.transfer_item_id === itemId);
        const sum = (f: (l: typeof itemLines[number]) => any) => itemLines.reduce((a, l) => a.add(f(l)), d(0));
        const [sent, got, short, value] = [sum((l) => l.dispatchedQty), sum((l) => l.receivedQty), sum((l) => l.shortageQty), sum((l) => l.shortageValue)];
        const u = (x: ReturnType<typeof d>) => `${fromBaseQty(p.units, item.uom_code, x).toString()} ${item.uom_code}`;
        await db.query(
          `INSERT INTO tasks (org_id, kind, title, ref_type, ref_id, assigned_role) VALUES ($1,'INVESTIGATION',$2,'TRANSFER',$3,'STORE_MANAGER')`,
          [ctx.orgId, `Investigate ${u(short)} of ${p.name} missing on ${t.transfer_no} (trip ${disp.trip_no})`, id]);
        await this.notify.create(db, ctx.orgId, { permission: 'discrepancy.resolve', severity: 'CRITICAL',
          title: `Shortage on ${t.transfer_no}: ${u(short)} of ${p.name}`,
          body: `Dispatched ${u(sent)}, received ${u(got)}. Value at verified cost ₹${money(value).toFixed(2)}. Trip ${disp.trip_no}.`,
          refType: 'TRANSFER', refId: id });
      }
      const status = rec.isMatched ? 'RECEIVED' : 'DISCREPANCY';
      await db.query('UPDATE transfer_orders SET status = $2, version = version + 1 WHERE id = $1', [id, status]);
      await this.log(db, ctx, 'transfer.receive', id, { status, packageCount: b.packageCount, sealIntact: b.sealIntact, counts: b.lines,
        shortageValue: rec.totalShortageValue.toFixed(2), discrepancies: discrepancies.map((x) => x.discrepancyNo) });
      return { ...(await this.detailIn(db, id)), reconciliation: {
        isMatched: rec.isMatched, totalShortageQty: rec.totalShortageQty.toFixed(3), totalShortageValue: rec.totalShortageValue.toFixed(2),
        totalDamagedValue: rec.totalDamagedValue.toFixed(2), totalExcessQty: rec.totalExcessQty.toFixed(3) }, newDiscrepancies: discrepancies };
    });
  }

  /** Resolving moves stock out of TRANSIT/QUARANTINE/DAMAGED to where it truly is, with journal impact. */
  resolveDiscrepancy(ctx: AuthContext, discrepancyId: string, b: z.infer<typeof ResolveBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const ds = (await db.query('SELECT * FROM discrepancies WHERE id = $1 FOR UPDATE', [discrepancyId])).rows[0];
      if (!ds) throw notFound('Discrepancy');
      if (ds.status === 'RESOLVED') throw conflict('INVALID_STATE', 'Discrepancy is already resolved');
      if (ds.ref_type !== 'TRANSFER') throw badRequest('UNSUPPORTED', 'Only transfer discrepancies can be resolved here');
      const t = await this.lock(db, ds.ref_id);
      ctx.require('discrepancy.resolve', t.to_location_id);
      const disp = (await db.query('SELECT * FROM transfer_dispatches WHERE transfer_id = $1', [t.id])).rows[0];
      const rcv = (await db.query('SELECT * FROM transfer_receipts WHERE transfer_id = $1', [t.id])).rows[0];
      if ([disp?.dispatched_by, disp?.loaded_by, rcv?.received_by].includes(ctx.userId)) {
        throw conflict('SEPARATION_OF_DUTIES', 'Someone involved in dispatch or receipt cannot resolve its discrepancy');
      }
      const allowed: Record<string, string[]> = {
        TRANSFER_SHORTAGE: ['FOUND_AT_DESTINATION', 'RETURNED_TO_SOURCE', 'WRITTEN_OFF', 'RECOVERED_FROM_RESPONSIBLE'],
        TRANSFER_DAMAGE: ['ACCEPTED', 'WRITTEN_OFF'],
        TRANSFER_EXCESS: ['ACCEPTED'],
      };
      if (!allowed[ds.kind]?.includes(b.resolution)) throw badRequest('INVALID_RESOLUTION', `${b.resolution} is not valid for ${ds.kind}`);
      const line = (await db.query('SELECT * FROM transfer_lines WHERE id = $1', [ds.ref_line_id])).rows[0];
      const transit = await getSystemLocation(db, 'TRANSIT');
      const loss = await getSystemLocation(db, 'LOSS');
      const q = d(ds.quantity).toFixed(3);
      const base = { productId: ds.product_id, batchId: ds.batch_id, unitCost: line.unit_cost, refLineId: line.id };
      const legs: Leg[] = [];
      const fromTransit = { ...base, locationId: transit.id, storageLocationId: transit.storageId, status: 'IN_TRANSIT' as const, qtyDelta: `-${q}` };
      let journal: { debit: string; credit: string } | null = null;
      if (ds.kind === 'TRANSFER_SHORTAGE') {
        if (b.resolution === 'FOUND_AT_DESTINATION') {
          const storage = b.storageLocationId ?? (await getDefaultStorage(db, t.to_location_id));
          await assertStorageInLocation(db, storage, t.to_location_id);
          legs.push(fromTransit, { ...base, locationId: t.to_location_id, storageLocationId: storage, status: 'AVAILABLE', qtyDelta: q, counterpartLocationId: transit.id });
        } else if (b.resolution === 'RETURNED_TO_SOURCE') {
          legs.push(fromTransit, { ...base, locationId: t.from_location_id, storageLocationId: line.from_storage_location_id, status: 'AVAILABLE', qtyDelta: q, counterpartLocationId: transit.id });
        } else {
          legs.push(fromTransit, { ...base, locationId: loss.id, storageLocationId: loss.storageId, status: 'LOST', qtyDelta: q, counterpartLocationId: transit.id });
          journal = { debit: b.resolution === 'WRITTEN_OFF' ? '5100' : '1300', credit: '1200' };
        }
      } else if (ds.kind === 'TRANSFER_DAMAGE' && b.resolution === 'WRITTEN_OFF') {
        legs.push({ ...base, locationId: t.to_location_id, storageLocationId: line.to_storage_location_id, status: 'DAMAGED', qtyDelta: `-${q}` },
          { ...base, locationId: loss.id, storageLocationId: loss.storageId, status: 'LOST', qtyDelta: q, counterpartLocationId: t.to_location_id });
        journal = { debit: '5110', credit: '1200' };
      } else if (ds.kind === 'TRANSFER_EXCESS') {
        legs.push({ ...base, locationId: t.to_location_id, storageLocationId: line.to_storage_location_id, status: 'QUARANTINE', qtyDelta: `-${q}` },
          { ...base, locationId: t.to_location_id, storageLocationId: line.to_storage_location_id, status: 'AVAILABLE', qtyDelta: q });
      }
      if (legs.length) {
        await this.ledger.post(db, { orgId: ctx.orgId, userId: ctx.userId, movementType: 'DISCREPANCY_RESOLUTION', refType: 'DISCREPANCY', refId: ds.id, reason: `${b.resolution}: ${b.notes}` }, legs);
      }
      if (journal && d(ds.value).gt(0)) {
        await this.posting.post(db, { orgId: ctx.orgId, userId: ctx.userId, refType: 'DISCREPANCY', refId: ds.id, locationId: t.to_location_id,
          narration: `${ds.discrepancy_no} ${b.resolution} on ${t.transfer_no}`, lines: [{ account: journal.debit, debit: ds.value }, { account: journal.credit, credit: ds.value }] });
      }
      await db.query(
        `UPDATE discrepancies SET status = 'RESOLVED', resolution = $2, resolution_notes = $3, evidence = evidence || $4::jsonb, resolved_by = $5, resolved_at = now() WHERE id = $1`,
        [ds.id, b.resolution, b.notes, JSON.stringify(b.evidence), ctx.userId]);
      const open = await db.query(`SELECT count(*)::int AS n FROM discrepancies WHERE ref_type = 'TRANSFER' AND ref_id = $1 AND status <> 'RESOLVED'`, [t.id]);
      if (!open.rows[0].n) await db.query(`UPDATE tasks SET status = 'DONE' WHERE ref_type = 'TRANSFER' AND ref_id = $1 AND status <> 'DONE'`, [t.id]);
      if (!open.rows[0].n && t.status === 'DISCREPANCY') await db.query(`UPDATE transfer_orders SET status = 'RECEIVED', version = version + 1 WHERE id = $1`, [t.id]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: 'discrepancy.resolve', entityType: 'discrepancy', entityId: ds.id,
        data: { resolution: b.resolution, notes: b.notes, evidence: b.evidence, value: ds.value, transferNo: t.transfer_no } });
      return { id: ds.id, status: 'RESOLVED', resolution: b.resolution, transferOpenDiscrepancies: open.rows[0].n };
    });
  }

  /** Closing is only possible when every discrepancy is resolved: no silent closure. */
  close(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.approve', t.to_location_id);
      const open = await db.query(`SELECT discrepancy_no FROM discrepancies WHERE ref_type = 'TRANSFER' AND ref_id = $1 AND status <> 'RESOLVED'`, [id]);
      if (open.rowCount) throw conflict('DISCREPANCY_OPEN', `Transfer has ${open.rowCount} unresolved discrepancy(ies)`, { open: open.rows.map((r) => r.discrepancy_no) });
      this.expect(t, 'RECEIVED');
      await db.query(`UPDATE transfer_orders SET status = 'CLOSED', closed_by = $2, closed_at = now(), version = version + 1 WHERE id = $1`, [id, ctx.userId]);
      await this.log(db, ctx, 'transfer.close', id);
      return this.detailIn(db, id);
    });
  }

  cancel(ctx: AuthContext, id: string, reason: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const t = await this.lock(db, id);
      ctx.require('transfer.approve', t.from_location_id);
      this.expect(t, 'REQUESTED', 'APPROVED', 'PICKED');
      await this.ledger.releaseReservations(db, 'TRANSFER', id, 'RELEASED');
      await db.query(`UPDATE transfer_orders SET status = 'CANCELLED', notes = coalesce(notes || E'\n', '') || $2, version = version + 1 WHERE id = $1`, [id, `Cancelled: ${reason}`]);
      await this.log(db, ctx, 'transfer.cancel', id, { reason });
      return this.detailIn(db, id);
    });
  }

  detail(ctx: AuthContext, id: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const d0 = await this.detailIn(db, id);
      if (!ctx.has('inventory.read', d0.fromLocationId) && !ctx.has('inventory.read', d0.toLocationId) && !ctx.hasAnywhere('transfer.receive')) throw forbidden();
      return d0;
    });
  }

  async detailIn(db: Db, id: string) {
    const t = (await db.query(
      `SELECT t.*, fl.code AS from_code, fl.name AS from_name, tl.code AS to_code, tl.name AS to_name,
              ru.username AS requested_by_name, au.username AS approved_by_name
         FROM transfer_orders t JOIN locations fl ON fl.id = t.from_location_id JOIN locations tl ON tl.id = t.to_location_id
         JOIN users ru ON ru.id = t.requested_by LEFT JOIN users au ON au.id = t.approved_by WHERE t.id = $1`, [id])).rows[0];
    if (!t) throw notFound('Transfer');
    const items = (await db.query(
      `SELECT ti.id, ti.product_id, p.sku, p.name, ti.uom_code, ti.requested_qty, ti.requested_qty_base
         FROM transfer_items ti JOIN products p ON p.id = ti.product_id WHERE ti.transfer_id = $1 ORDER BY p.name`, [id])).rows;
    const lines = (await db.query(
      `SELECT tl.id, tl.transfer_item_id, tl.product_id, p.sku, p.name, b.batch_no, b.expiry_date::text, sl.code AS from_storage_code,
              tl.picked_qty_base, tl.dispatched_qty_base, tl.received_good_qty_base, tl.received_damaged_qty_base, tl.unit_cost,
              dsl.code AS to_storage_code
         FROM transfer_lines tl JOIN products p ON p.id = tl.product_id JOIN batches b ON b.id = tl.batch_id
         JOIN storage_locations sl ON sl.id = tl.from_storage_location_id LEFT JOIN storage_locations dsl ON dsl.id = tl.to_storage_location_id
        WHERE tl.transfer_id = $1 ORDER BY sl.code, b.expiry_date NULLS LAST`, [id])).rows;
    const dispatch = (await db.query(
      `SELECT td.trip_no, td.dispatched_at, td.driver_ack_name, td.seal_no, td.package_count, v.registration_no, dr.name AS driver_name,
              lu.username AS loaded_by, du.username AS dispatched_by
         FROM transfer_dispatches td JOIN vehicles v ON v.id = td.vehicle_id JOIN drivers dr ON dr.id = td.driver_id
         JOIN users lu ON lu.id = td.loaded_by JOIN users du ON du.id = td.dispatched_by WHERE td.transfer_id = $1`, [id])).rows[0] ?? null;
    const receipt = (await db.query(
      `SELECT tr.received_at, tr.package_count, tr.seal_intact, tr.driver_ack_name, tr.notes, u.username AS received_by
         FROM transfer_receipts tr JOIN users u ON u.id = tr.received_by WHERE tr.transfer_id = $1`, [id])).rows[0] ?? null;
    const discrepancies = (await db.query(
      `SELECT ds.id, ds.discrepancy_no, ds.kind, p.name AS product, ds.quantity, ds.value, ds.status, ds.resolution, ds.resolution_notes, ds.created_at
         FROM discrepancies ds JOIN products p ON p.id = ds.product_id WHERE ds.ref_type = 'TRANSFER' AND ds.ref_id = $1 ORDER BY ds.created_at`, [id])).rows;
    return {
      id: t.id, transferNo: t.transfer_no, status: t.status, fromLocationId: t.from_location_id, toLocationId: t.to_location_id,
      from: { code: t.from_code, name: t.from_name }, to: { code: t.to_code, name: t.to_name },
      requestedBy: t.requested_by_name, requestedAt: t.requested_at, approvedBy: t.approved_by_name, approvedAt: t.approved_at, notes: t.notes,
      items, lines, dispatch, receipt, discrepancies,
    };
  }

  list(ctx: AuthContext, status?: string) {
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `SELECT t.id, t.transfer_no, t.status, t.requested_at, fl.code AS from_code, tl.code AS to_code, t.from_location_id, t.to_location_id,
                (SELECT count(*) FROM discrepancies ds WHERE ds.ref_type = 'TRANSFER' AND ds.ref_id = t.id AND ds.status <> 'RESOLVED')::int AS open_discrepancies,
                (SELECT coalesce(sum(value),0) FROM discrepancies ds WHERE ds.ref_type = 'TRANSFER' AND ds.ref_id = t.id AND ds.status <> 'RESOLVED' AND ds.kind = 'TRANSFER_SHORTAGE') AS open_shortage_value
           FROM transfer_orders t JOIN locations fl ON fl.id = t.from_location_id JOIN locations tl ON tl.id = t.to_location_id
          WHERE ($1::text IS NULL OR t.status = $1) ORDER BY t.requested_at DESC LIMIT 200`, [status ?? null]);
      return r.rows.filter((t) => ctx.has('inventory.read', t.from_location_id) || ctx.has('inventory.read', t.to_location_id) || ctx.has('transfer.receive', t.to_location_id));
    });
  }

  discrepancies(ctx: AuthContext, status?: string) {
    if (!ctx.hasAnywhere('discrepancy.read')) ctx.require('discrepancy.read');
    return this.db.tx(ctx.orgId, async (db) => (await db.query(
      `SELECT ds.*, p.name AS product, p.sku, t.transfer_no, td.trip_no, v.registration_no, dr.name AS driver_name, ru.username AS resolved_by_name
         FROM discrepancies ds JOIN products p ON p.id = ds.product_id
         LEFT JOIN transfer_orders t ON ds.ref_type = 'TRANSFER' AND t.id = ds.ref_id
         LEFT JOIN transfer_dispatches td ON td.transfer_id = t.id LEFT JOIN vehicles v ON v.id = td.vehicle_id LEFT JOIN drivers dr ON dr.id = td.driver_id
         LEFT JOIN users ru ON ru.id = ds.resolved_by
        WHERE ($1::text IS NULL OR ds.status = $1) ORDER BY ds.created_at DESC LIMIT 200`, [status ?? null])).rows);
  }
}
