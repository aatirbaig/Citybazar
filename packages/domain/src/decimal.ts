import Decimal from 'decimal.js';

/**
 * All money and quantity arithmetic goes through decimal.js. JavaScript floats are
 * never used for money. Money is rounded to 2 dp (paise), quantities to 3 dp
 * (grams / millilitres when the base unit is kg / litre).
 */
export const Dec = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = Decimal;
export type DecInput = Decimal.Value;

export const d = (v: DecInput): Decimal => new Dec(v);
export const money = (v: DecInput): Decimal => new Dec(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
export const qty = (v: DecInput): Decimal => new Dec(v).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
export const moneyStr = (v: DecInput): string => money(v).toFixed(2);
export const qtyStr = (v: DecInput): string => qty(v).toFixed(3);
export const ZERO = new Dec(0);

export class DomainError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'DomainError';
  }
}
