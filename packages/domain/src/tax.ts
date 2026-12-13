import { d, money, DomainError, DecInput, ZERO } from './decimal';
import type Decimal from 'decimal.js';

/**
 * GST line computation. Rates come from configuration (tax_rates table), never
 * hardcoded here. Intra-state supplies split GST equally into CGST + SGST;
 * inter-state supplies use IGST. Compensation cess is optional.
 *
 * NOTE: rounding conventions must be validated with City Bazar's accountant
 * before production use. Current convention: per-line rounding to paise, with
 * the tax split adjusted so that taxable + taxes == line net exactly.
 */
export interface TaxInput {
  /** Line amount after discounts (what the customer pays for the line when price includes tax). */
  netAmount: DecInput;
  gstRatePercent: DecInput;
  cessRatePercent?: DecInput;
  priceIncludesTax: boolean;
  interState: boolean;
}

export interface TaxBreakdown {
  taxableValue: Decimal;
  cgst: Decimal;
  sgst: Decimal;
  igst: Decimal;
  cess: Decimal;
  totalTax: Decimal;
  lineTotal: Decimal;
}

export function computeTax(input: TaxInput): TaxBreakdown {
  const net = money(input.netAmount);
  const rate = d(input.gstRatePercent);
  const cessRate = d(input.cessRatePercent ?? 0);
  if (net.lt(0)) throw new DomainError('INVALID_AMOUNT', 'Line amount cannot be negative');
  if (rate.lt(0) || rate.gt(100) || cessRate.lt(0) || cessRate.gt(400)) {
    throw new DomainError('INVALID_TAX_RATE', 'Tax rate out of range');
  }
  let taxable: Decimal;
  let gst: Decimal;
  let cess: Decimal;
  if (input.priceIncludesTax) {
    taxable = money(net.div(d(1).add(rate.add(cessRate).div(100))));
    cess = money(taxable.mul(cessRate).div(100));
    gst = net.sub(taxable).sub(cess); // balancing figure: exact to the paisa
    if (gst.lt(0)) {
      cess = cess.add(gst);
      gst = ZERO;
    }
  } else {
    taxable = net;
    gst = money(taxable.mul(rate).div(100));
    cess = money(taxable.mul(cessRate).div(100));
  }
  let cgst = ZERO, sgst = ZERO, igst = ZERO;
  if (input.interState) {
    igst = gst;
  } else {
    cgst = money(gst.div(2));
    sgst = gst.sub(cgst);
  }
  const totalTax = gst.add(cess);
  return { taxableValue: taxable, cgst, sgst, igst, cess, totalTax, lineTotal: taxable.add(totalTax) };
}
