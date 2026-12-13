import { d, qty, money, DecInput, ZERO } from './decimal';
import type Decimal from 'decimal.js';

export interface TransferLineCount {
  transferItemId: string;
  productId: string;
  batchId: string | null;
  dispatchedQty: DecInput;
  /** Received in good condition. */
  receivedGoodQty: DecInput;
  /** Received but damaged. Counted as received (custody transferred) but flagged. */
  receivedDamagedQty: DecInput;
  /** Verified inventory cost per base unit (from GRN / batch cost). */
  unitCost: DecInput;
}

export type VarianceKind = 'MATCHED' | 'SHORTAGE' | 'EXCESS' | 'DAMAGED';

export interface LineVariance {
  transferItemId: string;
  productId: string;
  batchId: string | null;
  dispatchedQty: Decimal;
  receivedQty: Decimal;
  shortageQty: Decimal;
  excessQty: Decimal;
  damagedQty: Decimal;
  shortageValue: Decimal;
  damagedValue: Decimal;
  kinds: VarianceKind[];
}

export interface TransferReconciliation {
  lines: LineVariance[];
  isMatched: boolean;
  totalShortageQty: Decimal;
  totalShortageValue: Decimal;
  totalDamagedValue: Decimal;
  totalExcessQty: Decimal;
}

/**
 * Reconciles dispatched vs received quantities. Example: 40 boxes dispatched,
 * 38 received -> SHORTAGE of 2, valued at verified unit cost.
 */
export function reconcileTransfer(lines: TransferLineCount[]): TransferReconciliation {
  const out: LineVariance[] = lines.map((l) => {
    const dispatched = qty(l.dispatchedQty);
    const good = qty(l.receivedGoodQty);
    const damaged = qty(l.receivedDamagedQty);
    if (good.lt(0) || damaged.lt(0) || dispatched.lt(0)) throw new Error('Quantities cannot be negative');
    const received = good.add(damaged);
    const shortage = dispatched.gt(received) ? dispatched.sub(received) : ZERO;
    const excess = received.gt(dispatched) ? received.sub(dispatched) : ZERO;
    const kinds: VarianceKind[] = [];
    if (shortage.gt(0)) kinds.push('SHORTAGE');
    if (excess.gt(0)) kinds.push('EXCESS');
    if (damaged.gt(0)) kinds.push('DAMAGED');
    if (!kinds.length) kinds.push('MATCHED');
    return {
      transferItemId: l.transferItemId,
      productId: l.productId,
      batchId: l.batchId,
      dispatchedQty: dispatched,
      receivedQty: received,
      shortageQty: shortage,
      excessQty: excess,
      damagedQty: damaged,
      shortageValue: money(shortage.mul(d(l.unitCost))),
      damagedValue: money(damaged.mul(d(l.unitCost))),
      kinds,
    };
  });
  const sum = (f: (l: LineVariance) => Decimal) => out.reduce((a, l) => a.add(f(l)), ZERO);
  return {
    lines: out,
    isMatched: out.every((l) => l.kinds.length === 1 && l.kinds[0] === 'MATCHED'),
    totalShortageQty: sum((l) => l.shortageQty),
    totalShortageValue: sum((l) => l.shortageValue),
    totalDamagedValue: sum((l) => l.damagedValue),
    totalExcessQty: sum((l) => l.excessQty),
  };
}
