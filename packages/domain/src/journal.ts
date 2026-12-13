import { money, DomainError, DecInput, ZERO } from './decimal';

export interface JournalLine {
  accountCode: string;
  debit: DecInput;
  credit: DecInput;
}

/** A journal is valid only if every line is one-sided, non-negative, and total debits == total credits. */
export function assertBalancedJournal(lines: JournalLine[]): void {
  if (lines.length < 2) throw new DomainError('JOURNAL_TOO_SHORT', 'A journal needs at least two lines');
  let dr = ZERO, cr = ZERO;
  for (const l of lines) {
    const de = money(l.debit), ce = money(l.credit);
    if (de.lt(0) || ce.lt(0)) throw new DomainError('JOURNAL_NEGATIVE', 'Journal amounts cannot be negative');
    if (de.gt(0) === ce.gt(0)) throw new DomainError('JOURNAL_LINE_INVALID', 'Each line must be either a debit or a credit');
    dr = dr.add(de);
    cr = cr.add(ce);
  }
  if (!dr.eq(cr)) throw new DomainError('JOURNAL_UNBALANCED', `Debits ${dr.toFixed(2)} != credits ${cr.toFixed(2)}`);
}
