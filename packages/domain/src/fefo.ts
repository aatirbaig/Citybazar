import { d, qty, DomainError, DecInput } from './decimal';
import type Decimal from 'decimal.js';

export interface BatchStock {
  batchId: string;
  /** ISO date (YYYY-MM-DD) or null when the product has no expiry. */
  expiryDate: string | null;
  /** ISO timestamp the batch was received, used for FIFO among equal expiries. */
  receivedAt: string;
  available: DecInput;
}

export interface BatchAllocation {
  batchId: string;
  quantity: Decimal;
  expiryDate: string | null;
}

export interface FefoOptions {
  /** Date used to exclude expired batches. ISO YYYY-MM-DD. */
  asOf: string;
  /** When true, return a partial allocation and shortfall instead of throwing. */
  allowPartial?: boolean;
}

export interface FefoResult {
  allocations: BatchAllocation[];
  allocated: Decimal;
  shortfall: Decimal;
}

/** Orders batches First-Expiry-First-Out; batches without expiry go last; ties broken FIFO. */
export function sortFefo<T extends BatchStock>(batches: T[]): T[] {
  return [...batches].sort((a, b) => {
    if (a.expiryDate !== b.expiryDate) {
      if (a.expiryDate === null) return 1;
      if (b.expiryDate === null) return -1;
      return a.expiryDate < b.expiryDate ? -1 : 1;
    }
    if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? -1 : 1;
    return a.batchId < b.batchId ? -1 : 1;
  });
}

/**
 * Allocates a required quantity across batches using FEFO. Expired batches
 * (expiry strictly before asOf) are never allocated for sale or transfer.
 */
export function allocateFefo(batches: BatchStock[], required: DecInput, opts: FefoOptions): FefoResult {
  let remaining = qty(required);
  if (remaining.lte(0)) throw new DomainError('INVALID_QUANTITY', 'Required quantity must be greater than zero');
  const usable = sortFefo(batches).filter(
    (b) => d(b.available).gt(0) && (b.expiryDate === null || b.expiryDate >= opts.asOf),
  );
  const allocations: BatchAllocation[] = [];
  for (const b of usable) {
    if (remaining.lte(0)) break;
    const take = Decimal_min(d(b.available), remaining);
    allocations.push({ batchId: b.batchId, quantity: qty(take), expiryDate: b.expiryDate });
    remaining = qty(remaining.sub(take));
  }
  const allocated = qty(d(required).sub(remaining));
  if (remaining.gt(0) && !opts.allowPartial) {
    throw new DomainError('INSUFFICIENT_STOCK', `Insufficient unexpired stock: short by ${remaining.toFixed(3)}`, {
      required: qty(required).toFixed(3),
      available: allocated.toFixed(3),
    });
  }
  return { allocations, allocated, shortfall: remaining };
}

function Decimal_min(a: Decimal, b: Decimal): Decimal {
  return a.lte(b) ? a : b;
}
