import { Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import { sha256 } from '../auth/crypto';

const GENESIS = '0'.repeat(64);

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

export interface AuditEntry {
  orgId: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  data?: Record<string, unknown>;
  ip?: string;
}

/**
 * Tamper-evident audit trail: each row's hash covers its content and the
 * previous row's hash. Rows are append-only at the database level.
 */
@Injectable()
export class AuditService {
  async record(db: Db, e: AuditEntry): Promise<void> {
    // serialise writers per organisation so the chain is linear
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`audit:${e.orgId}`]);
    const last = await db.query('SELECT hash FROM audit_logs WHERE org_id = $1 ORDER BY id DESC LIMIT 1', [e.orgId]);
    const prev = last.rows[0]?.hash ?? GENESIS;
    const createdAt = new Date().toISOString();
    const data = JSON.parse(JSON.stringify(e.data ?? {}));
    const hash = sha256(prev + canonical({ org: e.orgId, actor: e.actorId, action: e.action, type: e.entityType, id: e.entityId ?? null, data, at: createdAt }));
    await db.query(
      `INSERT INTO audit_logs (org_id, actor_id, action, entity_type, entity_id, data, ip, prev_hash, hash, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [e.orgId, e.actorId, e.action, e.entityType, e.entityId ?? null, data, e.ip ?? null, prev, hash, createdAt],
    );
  }

  /** Recomputes the whole chain. Returns the first broken row, if any. */
  async verify(db: Db, orgId: string): Promise<{ ok: boolean; checked: number; brokenAtId?: string }> {
    const rows = await db.query(
      `SELECT id, actor_id, action, entity_type, entity_id, data, prev_hash, hash,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
         FROM audit_logs WHERE org_id = $1 ORDER BY id`, [orgId]);
    let prev = GENESIS;
    for (const r of rows.rows) {
      const expect = sha256(prev + canonical({ org: orgId, actor: r.actor_id, action: r.action, type: r.entity_type, id: r.entity_id, data: r.data, at: r.at }));
      if (r.prev_hash !== prev || r.hash !== expect) return { ok: false, checked: rows.rowCount ?? 0, brokenAtId: String(r.id) };
      prev = r.hash;
    }
    return { ok: true, checked: rows.rowCount ?? 0 };
  }
}
