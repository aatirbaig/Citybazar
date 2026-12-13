import { d, qty, DomainError, DecInput } from './decimal';
import type Decimal from 'decimal.js';

/** A product unit of measure, e.g. BOX = 12 base PCS, or KG = 1 base KG. */
export interface ProductUnit {
  code: string;
  /** How many base units one of this unit contains. Must be > 0. */
  factorToBase: DecInput;
  /** Whether fractional quantities are allowed (weight-based units). */
  allowsFraction: boolean;
}

export function findUnit(units: ProductUnit[], code: string): ProductUnit {
  const u = units.find((x) => x.code === code);
  if (!u) throw new DomainError('UNIT_NOT_CONFIGURED', `Unit ${code} is not configured for this product`);
  return u;
}

/** Converts a quantity in a product unit to the product's base unit. */
export function toBaseQty(units: ProductUnit[], unitCode: string, quantity: DecInput): Decimal {
  const u = findUnit(units, unitCode);
  const q = d(quantity);
  if (q.lte(0)) throw new DomainError('INVALID_QUANTITY', 'Quantity must be greater than zero');
  if (!u.allowsFraction && !q.isInteger()) {
    throw new DomainError('FRACTION_NOT_ALLOWED', `Unit ${unitCode} does not allow fractional quantities`);
  }
  const factor = d(u.factorToBase);
  if (factor.lte(0)) throw new DomainError('INVALID_UNIT_FACTOR', `Unit ${unitCode} has an invalid factor`);
  return qty(q.mul(factor));
}

/** Converts a base quantity to a target unit (may be fractional). */
export function fromBaseQty(units: ProductUnit[], unitCode: string, baseQuantity: DecInput): Decimal {
  const u = findUnit(units, unitCode);
  return qty(d(baseQuantity).div(d(u.factorToBase)));
}
