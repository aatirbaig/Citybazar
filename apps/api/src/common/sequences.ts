import { Db } from '../db/db.service';

/** Gap-free per-scope document numbering (row-locked inside the caller's transaction). */
export async function nextNumber(db: Db, orgId: string, scope: string): Promise<number> {
  const r = await db.query(
    `INSERT INTO document_sequences (org_id, scope, next_value) VALUES ($1, $2, 2)
     ON CONFLICT (org_id, scope) DO UPDATE SET next_value = document_sequences.next_value + 1
     RETURNING next_value - 1 AS n`,
    [orgId, scope],
  );
  return Number(r.rows[0].n);
}

export async function nextDocNo(db: Db, orgId: string, scope: string, prefix: string, width = 6): Promise<string> {
  const n = await nextNumber(db, orgId, scope);
  return `${prefix}${String(n).padStart(width, '0')}`;
}
