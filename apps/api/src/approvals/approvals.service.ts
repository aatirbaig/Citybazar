import { Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../auth/context';
import { InventoryService } from '../inventory/inventory.service';
import { conflict, forbidden, notFound } from '../common/errors';
import { z } from '../common/validation';

export const DecideBody = z.object({ approve: z.boolean(), note: z.string().optional() });
const KIND_PERMISSION: Record<string, string> = { STOCK_ADJUSTMENT: 'inventory.adjust.approve' };

@Injectable()
export class ApprovalsService {
  constructor(private readonly db: DbService, private readonly audit: AuditService, private readonly inventory: InventoryService) {}

  pending(ctx: AuthContext) {
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(
        `SELECT a.id, a.kind, a.location_id, a.payload, a.created_at, u.username AS requested_by
           FROM approval_requests a JOIN users u ON u.id = a.requested_by WHERE a.status = 'PENDING' ORDER BY a.created_at`);
      return r.rows.filter((a) => ctx.has(KIND_PERMISSION[a.kind] ?? 'approvals.decide', a.location_id));
    });
  }

  decide(ctx: AuthContext, id: string, b: z.infer<typeof DecideBody>) {
    return this.db.tx(ctx.orgId, async (db) => {
      const a = (await db.query('SELECT * FROM approval_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!a) throw notFound('Approval request');
      const perm = KIND_PERMISSION[a.kind] ?? 'approvals.decide';
      if (!ctx.has(perm, a.location_id)) throw forbidden(`Missing permission ${perm}`);
      if (a.status !== 'PENDING') throw conflict('INVALID_STATE', `Request already ${a.status}`);
      if (a.requested_by === ctx.userId) throw conflict('SELF_APPROVAL', 'You cannot approve your own request');
      let movementId: string | null = null;
      if (b.approve && a.kind === 'STOCK_ADJUSTMENT') movementId = await this.inventory.executeAdjustment(db, ctx, id, a.payload);
      const status = b.approve ? (movementId ? 'EXECUTED' : 'APPROVED') : 'REJECTED';
      await db.query('UPDATE approval_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1', [id, status, ctx.userId, b.note ?? null]);
      await this.audit.record(db, { orgId: ctx.orgId, actorId: ctx.userId, action: b.approve ? 'approval.approve' : 'approval.reject', entityType: 'approval_request', entityId: id, data: { kind: a.kind, note: b.note, movementId } });
      return { id, status, movementId };
    });
  }

  notifications(ctx: AuthContext) {
    return this.db.tx(ctx.orgId, async (db) => {
      const r = await db.query(`SELECT * FROM notifications WHERE (user_id = $1 OR user_id IS NULL) AND read_at IS NULL ORDER BY created_at DESC LIMIT 100`, [ctx.userId]);
      return r.rows.filter((n) => !n.audience_permission || ctx.hasAnywhere(n.audience_permission));
    });
  }
}
