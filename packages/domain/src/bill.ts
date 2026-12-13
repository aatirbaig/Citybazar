import { Dec, d, money, qty, DomainError, DecInput, ZERO } from './decimal';
import { computeTax, TaxBreakdown } from './tax';
import type Decimal from 'decimal.js';

export type DiscountSpec =
  | { type: 'NONE' }
  | { type: 'PERCENT'; value: DecInput }
  | { type: 'AMOUNT'; value: DecInput };

/** Buy `buyQty` get `freeQty` free of the same product (BOGO = buy 1 get 1). */
export interface BuyXGetYScheme {
  schemeId: string;
  buyQty: number;
  freeQty: number;
}

/** Quantity break: from `minQty` base units the unit price becomes `unitPrice`. */
export interface QuantityBreak {
  minQty: DecInput;
  unitPrice: DecInput;
}

export interface BillLineInput {
  lineNo: number;
  productId: string;
  description: string;
  /** Quantity in the selling unit. */
  quantity: DecInput;
  /** Resolved unit selling price (retail, wholesale or customer-specific), before discounts. */
  unitPrice: DecInput;
  mrp?: DecInput | null;
  gstRatePercent: DecInput;
  cessRatePercent?: DecInput;
  hsnCode?: string | null;
  discount?: DiscountSpec;
  quantityBreaks?: QuantityBreak[];
  scheme?: BuyXGetYScheme | null;
}

export interface BillOptions {
  priceIncludesTax: boolean;
  interState: boolean;
  /** Round the invoice total to the nearest rupee and record the round-off. */
  roundToRupee: boolean;
  /** Discount percentage (of line gross) above which manager approval is required. */
  managerApprovalDiscountPercent: DecInput;
}

export interface BillLineResult extends TaxBreakdown {
  lineNo: number;
  productId: string;
  description: string;
  hsnCode: string | null;
  quantity: Decimal;
  unitPrice: Decimal;
  grossAmount: Decimal;
  schemeDiscount: Decimal;
  manualDiscount: Decimal;
  totalDiscount: Decimal;
  netAmount: Decimal;
  gstRatePercent: Decimal;
  freeQuantity: Decimal;
  requiresApproval: boolean;
}

export interface TaxSummaryRow {
  gstRatePercent: string;
  taxableValue: Decimal;
  cgst: Decimal;
  sgst: Decimal;
  igst: Decimal;
  cess: Decimal;
}

export interface BillResult {
  lines: BillLineResult[];
  grossAmount: Decimal;
  totalDiscount: Decimal;
  taxableValue: Decimal;
  cgst: Decimal;
  sgst: Decimal;
  igst: Decimal;
  cess: Decimal;
  totalTax: Decimal;
  subTotal: Decimal;
  roundOff: Decimal;
  grandTotal: Decimal;
  taxSummary: TaxSummaryRow[];
  requiresApproval: boolean;
}

export function resolveUnitPrice(base: DecInput, quantity: DecInput, breaks?: QuantityBreak[]): Decimal {
  let price = money(base);
  if (!breaks?.length) return price;
  const q = d(quantity);
  const applicable = breaks
    .filter((b) => q.gte(d(b.minQty)))
    .sort((a, b) => d(b.minQty).cmp(d(a.minQty)));
  if (applicable.length) price = money(applicable[0].unitPrice);
  return price;
}

export function computeBillLine(line: BillLineInput, opts: BillOptions): BillLineResult {
  const quantity = qty(line.quantity);
  if (quantity.lte(0)) throw new DomainError('INVALID_QUANTITY', `Line ${line.lineNo}: quantity must be > 0`);
  const unitPrice = resolveUnitPrice(line.unitPrice, quantity, line.quantityBreaks);
  if (unitPrice.lt(0)) throw new DomainError('INVALID_PRICE', `Line ${line.lineNo}: price cannot be negative`);
  if (line.mrp != null && opts.priceIncludesTax && unitPrice.gt(d(line.mrp))) {
    throw new DomainError('PRICE_ABOVE_MRP', `Line ${line.lineNo}: selling price exceeds MRP`);
  }
  const gross = money(unitPrice.mul(quantity));

  let freeQuantity = ZERO;
  let schemeDiscount = ZERO;
  if (line.scheme) {
    const { buyQty, freeQty } = line.scheme;
    if (buyQty <= 0 || freeQty <= 0) throw new DomainError('INVALID_SCHEME', 'Scheme quantities must be positive');
    const group = buyQty + freeQty;
    const groups = quantity.div(group).floor();
    freeQuantity = groups.mul(freeQty);
    schemeDiscount = money(freeQuantity.mul(unitPrice));
  }

  const afterScheme = gross.sub(schemeDiscount);
  let manualDiscount = ZERO;
  const disc = line.discount ?? { type: 'NONE' };
  if (disc.type === 'PERCENT') {
    const p = d(disc.value);
    if (p.lt(0) || p.gt(100)) throw new DomainError('INVALID_DISCOUNT', `Line ${line.lineNo}: discount % out of range`);
    manualDiscount = money(afterScheme.mul(p).div(100));
  } else if (disc.type === 'AMOUNT') {
    manualDiscount = money(disc.value);
    if (manualDiscount.lt(0)) throw new DomainError('INVALID_DISCOUNT', `Line ${line.lineNo}: discount cannot be negative`);
  }
  if (manualDiscount.gt(afterScheme)) {
    throw new DomainError('DISCOUNT_EXCEEDS_AMOUNT', `Line ${line.lineNo}: discount exceeds line amount`);
  }
  const net = afterScheme.sub(manualDiscount);
  const tax = computeTax({
    netAmount: net,
    gstRatePercent: line.gstRatePercent,
    cessRatePercent: line.cessRatePercent,
    priceIncludesTax: opts.priceIncludesTax,
    interState: opts.interState,
  });
  const manualPct = gross.gt(0) ? manualDiscount.div(gross).mul(100) : ZERO;
  return {
    ...tax,
    lineNo: line.lineNo,
    productId: line.productId,
    description: line.description,
    hsnCode: line.hsnCode ?? null,
    quantity,
    unitPrice,
    grossAmount: gross,
    schemeDiscount,
    manualDiscount,
    totalDiscount: schemeDiscount.add(manualDiscount),
    netAmount: net,
    gstRatePercent: d(line.gstRatePercent),
    freeQuantity,
    requiresApproval: manualPct.gt(d(opts.managerApprovalDiscountPercent)),
  };
}

export function computeBill(lines: BillLineInput[], opts: BillOptions): BillResult {
  if (!lines.length) throw new DomainError('EMPTY_BILL', 'A bill must contain at least one line');
  const results = lines.map((l) => computeBillLine(l, opts));
  const sum = (f: (l: BillLineResult) => Decimal) => results.reduce((acc, l) => acc.add(f(l)), ZERO);
  const subTotal = sum((l) => l.lineTotal);
  const grandTotal = opts.roundToRupee ? subTotal.toDecimalPlaces(0, Dec.ROUND_HALF_UP) : subTotal;
  const summary = new Map<string, TaxSummaryRow>();
  for (const l of results) {
    const key = l.gstRatePercent.toFixed(2);
    const row = summary.get(key) ?? { gstRatePercent: key, taxableValue: ZERO, cgst: ZERO, sgst: ZERO, igst: ZERO, cess: ZERO };
    row.taxableValue = row.taxableValue.add(l.taxableValue);
    row.cgst = row.cgst.add(l.cgst);
    row.sgst = row.sgst.add(l.sgst);
    row.igst = row.igst.add(l.igst);
    row.cess = row.cess.add(l.cess);
    summary.set(key, row);
  }
  return {
    lines: results,
    grossAmount: sum((l) => l.grossAmount),
    totalDiscount: sum((l) => l.totalDiscount),
    taxableValue: sum((l) => l.taxableValue),
    cgst: sum((l) => l.cgst),
    sgst: sum((l) => l.sgst),
    igst: sum((l) => l.igst),
    cess: sum((l) => l.cess),
    totalTax: sum((l) => l.totalTax),
    subTotal,
    roundOff: money(grandTotal).sub(subTotal),
    grandTotal: money(grandTotal),
    taxSummary: [...summary.values()].sort((a, b) => d(a.gstRatePercent).cmp(d(b.gstRatePercent))),
    requiresApproval: results.some((l) => l.requiresApproval),
  };
}
