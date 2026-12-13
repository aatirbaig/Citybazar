import { Injectable } from '@nestjs/common';
import { assertBalancedJournal, money } from '@cbos/domain';
import { Db } from '../db/db.service';
import { nextDocNo } from '../common/sequences';
import { AppError } from '../common/errors';

export interface PostingLine { account: string; debit?: string; credit?: string }

/**
 * Posts balanced double-entry journals. Balance is checked in code first and
 * again by a deferred database constraint trigger at commit. Journals are
 * append-only; corrections are reversal journals.
 */
@Injectable()
export class PostingService {
  async post(db: Db, p: { orgId: string; userId: string; refType: string; refId: string; narration: string; locationId?: string | null; date?: string; lines: PostingLine[]; reversalOf?: string }) {
    const lines = p.lines
      .map((l) => ({ accountCode: l.account, debit: money(l.debit ?? 0), credit: money(l.credit ?? 0) }))
      .filter((l) => !l.debit.isZero() || !l.credit.isZero())
      .map((l) => (l.debit.lt(0) || l.credit.lt(0) ? { accountCode: l.accountCode, debit: l.credit.abs(), credit: l.debit.abs() } : l));
    if (!lines.length) return null;
    assertBalancedJournal(lines);
    const accounts = await db.query('SELECT id, code FROM accounts WHERE code = ANY($1)', [lines.map((l) => l.accountCode)]);
    const ids = new Map(accounts.rows.map((r) => [r.code, r.id]));
    const journalNo = await nextDocNo(db, p.orgId, 'JRN', 'JV-');
    const j = await db.query(
      `INSERT INTO journals (org_id, journal_no, journal_date, ref_type, ref_id, narration, location_id, reversal_of, posted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [p.orgId, journalNo, p.date ?? new Date().toISOString().slice(0, 10), p.refType, p.refId, p.narration, p.locationId ?? null, p.reversalOf ?? null, p.userId]);
    for (const l of lines) {
      const acc = ids.get(l.accountCode);
      if (!acc) throw new AppError(500, 'MISCONFIGURED', `Account ${l.accountCode} missing`);
      await db.query('INSERT INTO journal_lines (org_id, journal_id, account_id, debit, credit) VALUES ($1,$2,$3,$4,$5)',
        [p.orgId, j.rows[0].id, acc, l.debit.toFixed(2), l.credit.toFixed(2)]);
    }
    return j.rows[0].id as string;
  }
}
