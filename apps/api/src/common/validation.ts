import { z } from 'zod';
export { z };
export const uuid = z.string().uuid();
/** Decimal values travel as strings (or numbers) and are parsed with decimal.js, never as floats. */
export const decimalStr = z.union([z.string(), z.number()]).transform(String).refine((s) => /^-?\d+(\.\d+)?$/.test(s), 'must be a decimal number');
export const positiveDecimal = decimalStr.refine((s) => Number(s) > 0, 'must be greater than zero');
export const nonNegDecimal = decimalStr.refine((s) => Number(s) >= 0, 'must be zero or more');
export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  return schema.parse(data);
}
