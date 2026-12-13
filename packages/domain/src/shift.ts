import { money, DecInput } from './decimal';
import type Decimal from 'decimal.js';

export interface ShiftCashInput {
  openingCash: DecInput;
  cashSales: DecInput;
  cashRefunds: DecInput;
  cashPaidIn: DecInput;
  cashPaidOut: DecInput;
  countedCash: DecInput;
}

export interface ShiftCashResult {
  expectedCash: Decimal;
  countedCash: Decimal;
  variance: Decimal;
  status: 'BALANCED' | 'SHORT' | 'OVER';
}

/** End-of-shift cash reconciliation: expected = opening + sales - refunds + paid in - paid out. */
export function reconcileShiftCash(i: ShiftCashInput): ShiftCashResult {
  const expected = money(i.openingCash).add(money(i.cashSales)).sub(money(i.cashRefunds)).add(money(i.cashPaidIn)).sub(money(i.cashPaidOut));
  const counted = money(i.countedCash);
  const variance = counted.sub(expected);
  return { expectedCash: expected, countedCash: counted, variance, status: variance.isZero() ? 'BALANCED' : variance.lt(0) ? 'SHORT' : 'OVER' };
}
