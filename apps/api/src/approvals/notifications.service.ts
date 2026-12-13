import { Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';

@Injectable()
export class NotificationsService {
  async create(db: Db, orgId: string, n: { permission?: string; userId?: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; title: string; body: string; refType?: string; refId?: string }) {
    await db.query(
      `INSERT INTO notifications (org_id, audience_permission, user_id, severity, title, body, ref_type, ref_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [orgId, n.permission ?? null, n.userId ?? null, n.severity, n.title, n.body, n.refType ?? null, n.refId ?? null]);
  }
}
