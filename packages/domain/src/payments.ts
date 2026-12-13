import { money, DomainError, DecInput, ZERO } from './decimal';
import type Decimal from 'decimal.js';

export type PaymentMethod = 'CASH' | 'UPI' | 'CARD' | 'CREDIT' | 'STORE_CREDIT';
/**
 * CONFIRMED: money verifiably received (cash in drawer, or gateway/terminal confirmation reference).
 * PENDING: electronic payment awaiting confirmation. Never counted as paid.
 * FAILED: rejected.
 */
export type PaymentStatus = 'CONFIRMED' | 'PENDING' | 'FAILED';

export interface PaymentInput {
  method: PaymentMethod;
  amount: DecInput;
  /** For cash: amount tendered by customer (>= amount). Change is returned. */
  tendered?: DecInput;
  /** UPI RRN / card terminal approval code. Required for CONFIRMED electronic payments. */
  reference?: string | null;
  status?: PaymentStatus;
}

export interface PaymentSettlement {
  confirmedPaid: Decimal;
  pending: Decimal;
  credit: Decimal;
  balanceDue: Decimal;
  changeDue: Decimal;
  status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | 'AWAITING_CONFIRMATION';
  requiresCreditApproval: boolean;
  normalized: Array<Required<Pick<PaymentInput, 'method'>> & { amount: Decimal; status: PaymentStatus; reference: string | null; tendered: Decimal | null }>;
}

/**
 * Validates payments against an invoice total. Electronic payments are only
 * CONFIRMED with a reference; otherwise they stay PENDING and do not count as paid.
 */
export function settlePayments(invoiceTotal: DecInput, payments: PaymentInput[]): PaymentSettlement {
  const total = money(invoiceTotal);
  let confirmed = ZERO, pending = ZERO, credit = ZERO, change = ZERO;
  const normalized: PaymentSettlement['normalized'] = [];
  for (const p of payments) {
    const amount = money(p.amount);
    if (amount.lte(0)) throw new DomainError('INVALID_PAYMENT', 'Payment amount must be greater than zero');
    let status: PaymentStatus = p.status ?? 'CONFIRMED';
    let tendered: Decimal | null = null;
    if (p.method === 'CASH') {
      status = 'CONFIRMED';
      if (p.tendered != null) {
        tendered = money(p.tendered);
        if (tendered.lt(amount)) throw new DomainError('INSUFFICIENT_TENDER', 'Cash tendered is less than cash amount');
        change = change.add(tendered.sub(amount));
      }
    } else if (p.method === 'UPI' || p.method === 'CARD') {
      if (status === 'CONFIRMED' && !p.reference?.trim()) {
        throw new DomainError('PAYMENT_UNCONFIRMED', `${p.method} payment cannot be confirmed without a reference`);
      }
    } else if (p.method === 'CREDIT') {
      status = 'PENDING';
    }
    if (status === 'FAILED') {
      normalized.push({ method: p.method, amount, status, reference: p.reference ?? null, tendered });
      continue;
    }
    if (p.method === 'CREDIT') credit = credit.add(amount);
    else if (status === 'CONFIRMED') confirmed = confirmed.add(amount);
    else pending = pending.add(amount);
    normalized.push({ method: p.method, amount, status, reference: p.reference ?? null, tendered });
  }
  const allocated = confirmed.add(pending).add(credit);
  if (allocated.gt(total)) {
    throw new DomainError('OVERPAYMENT', 'Payments exceed invoice total; record change via cash tendered instead');
  }
  const balanceDue = total.sub(confirmed);
  let status: PaymentSettlement['status'];
  if (balanceDue.lte(0)) status = 'PAID';
  else if (pending.gt(0) && confirmed.add(pending).gte(total)) status = 'AWAITING_CONFIRMATION';
  else if (confirmed.gt(0) || pending.gt(0)) status = 'PARTIALLY_PAID';
  else status = 'UNPAID';
  return {
    confirmedPaid: confirmed,
    pending,
    credit,
    balanceDue,
    changeDue: change,
    status,
    requiresCreditApproval: credit.gt(0) || total.sub(allocated).gt(0),
    normalized,
  };
}
