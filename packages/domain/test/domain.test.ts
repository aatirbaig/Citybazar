import {
  allocateFefo, computeBill, computeTax, toBaseQty, settlePayments, reconcileTransfer,
  reconcileShiftCash, assertBalancedJournal, DomainError, BillOptions,
} from '../src';

const retailOpts: BillOptions = { priceIncludesTax: true, interState: false, roundToRupee: true, managerApprovalDiscountPercent: 10 };

describe('unit conversion', () => {
  const units = [
    { code: 'PCS', factorToBase: 1, allowsFraction: false },
    { code: 'BOX', factorToBase: 12, allowsFraction: false },
  ];
  const kg = [{ code: 'KG', factorToBase: 1, allowsFraction: true }, { code: 'G', factorToBase: '0.001', allowsFraction: true }];
  it('converts cases/boxes to base pieces', () => expect(toBaseQty(units, 'BOX', 40).toString()).toBe('480'));
  it('supports loose weight in grams', () => expect(toBaseQty(kg, 'G', 750).toFixed(3)).toBe('0.750'));
  it('rejects fractional pieces', () => expect(() => toBaseQty(units, 'PCS', 1.5)).toThrow(DomainError));
  it('rejects unknown units', () => expect(() => toBaseQty(units, 'KG', 1)).toThrow(/not configured/));
});

describe('FEFO allocation', () => {
  const batches = [
    { batchId: 'late', expiryDate: '2027-03-01', receivedAt: '2026-11-01T00:00:00Z', available: 10 },
    { batchId: 'expired', expiryDate: '2026-12-01', receivedAt: '2026-10-01T00:00:00Z', available: 50 },
    { batchId: 'early', expiryDate: '2027-01-15', receivedAt: '2026-11-20T00:00:00Z', available: 4 },
    { batchId: 'noexp', expiryDate: null, receivedAt: '2026-09-01T00:00:00Z', available: 100 },
  ];
  it('picks earliest unexpired expiry first and skips expired stock', () => {
    const r = allocateFefo(batches, 12, { asOf: '2026-12-13' });
    expect(r.allocations.map((a) => [a.batchId, a.quantity.toString()])).toEqual([['early', '4'], ['late', '8']]);
  });
  it('uses no-expiry batches last', () => {
    const r = allocateFefo(batches, 20, { asOf: '2026-12-13' });
    expect(r.allocations.map((a) => a.batchId)).toEqual(['early', 'late', 'noexp']);
  });
  it('throws on insufficient unexpired stock (expired stock never counts)', () => {
    expect(() => allocateFefo(batches.slice(0, 3), 20, { asOf: '2026-12-13' })).toThrow(/Insufficient/);
  });
  it('returns shortfall when partial allowed', () => {
    const r = allocateFefo(batches.slice(0, 3), 20, { asOf: '2026-12-13', allowPartial: true });
    expect(r.shortfall.toString()).toBe('6');
  });
});

describe('GST', () => {
  it('splits inclusive price into taxable + CGST/SGST exactly', () => {
    const t = computeTax({ netAmount: 105, gstRatePercent: 5, priceIncludesTax: true, interState: false });
    expect(t.taxableValue.toFixed(2)).toBe('100.00');
    expect(t.cgst.toFixed(2)).toBe('2.50');
    expect(t.sgst.toFixed(2)).toBe('2.50');
    expect(t.lineTotal.toFixed(2)).toBe('105.00');
  });
  it('keeps totals exact when rounding is awkward (inclusive 18%)', () => {
    const t = computeTax({ netAmount: 99.99, gstRatePercent: 18, priceIncludesTax: true, interState: false });
    expect(t.taxableValue.add(t.cgst).add(t.sgst).toFixed(2)).toBe('99.99');
  });
  it('uses IGST for inter-state exclusive pricing', () => {
    const t = computeTax({ netAmount: 1000, gstRatePercent: 12, priceIncludesTax: false, interState: true });
    expect(t.igst.toFixed(2)).toBe('120.00');
    expect(t.cgst.toFixed(2)).toBe('0.00');
    expect(t.lineTotal.toFixed(2)).toBe('1120.00');
  });
  it('handles exempt (0%) goods', () => {
    const t = computeTax({ netAmount: 50, gstRatePercent: 0, priceIncludesTax: true, interState: false });
    expect(t.totalTax.toFixed(2)).toBe('0.00');
  });
  it('rejects invalid rates', () => expect(() => computeTax({ netAmount: 1, gstRatePercent: -1, priceIncludesTax: true, interState: false })).toThrow());
});

describe('bill computation', () => {
  it('computes a mixed bill with scheme, discount, round-off and tax summary', () => {
    const bill = computeBill([
      { lineNo: 1, productId: 'atta', description: 'Atta 5kg', quantity: 1, unitPrice: 265, mrp: 280, gstRatePercent: 0 },
      { lineNo: 2, productId: 'chips', description: 'Chips', quantity: 4, unitPrice: 20, mrp: 20, gstRatePercent: 12, scheme: { schemeId: 'bogo', buyQty: 1, freeQty: 1 } },
      { lineNo: 3, productId: 'oil', description: 'Oil 1L', quantity: 2, unitPrice: 145.5, mrp: 150, gstRatePercent: 5, discount: { type: 'PERCENT', value: 5 } },
    ], retailOpts);
    expect(bill.lines[1].freeQuantity.toString()).toBe('2');
    expect(bill.lines[1].netAmount.toFixed(2)).toBe('40.00');
    expect(bill.lines[2].netAmount.toFixed(2)).toBe('276.45');
    expect(bill.subTotal.toFixed(2)).toBe('581.45');
    expect(bill.grandTotal.toFixed(2)).toBe('581.00');
    expect(bill.roundOff.toFixed(2)).toBe('-0.45');
    expect(bill.taxSummary.map((r) => r.gstRatePercent)).toEqual(['0.00', '5.00', '12.00']);
    expect(bill.taxableValue.add(bill.totalTax).toFixed(2)).toBe(bill.subTotal.toFixed(2));
    expect(bill.requiresApproval).toBe(false);
  });
  it('flags discounts above the manager threshold', () => {
    const bill = computeBill([{ lineNo: 1, productId: 'x', description: 'x', quantity: 1, unitPrice: 100, gstRatePercent: 5, discount: { type: 'PERCENT', value: 15 } }], retailOpts);
    expect(bill.requiresApproval).toBe(true);
  });
  it('applies quantity breaks (wholesale pricing)', () => {
    const bill = computeBill([{ lineNo: 1, productId: 'x', description: 'x', quantity: 24, unitPrice: 10, gstRatePercent: 0, quantityBreaks: [{ minQty: 12, unitPrice: 9 }, { minQty: 24, unitPrice: 8.5 }] }], retailOpts);
    expect(bill.lines[0].grossAmount.toFixed(2)).toBe('204.00');
  });
  it('blocks selling above MRP, empty bills, and discounts larger than the line', () => {
    expect(() => computeBill([{ lineNo: 1, productId: 'x', description: 'x', quantity: 1, unitPrice: 110, mrp: 100, gstRatePercent: 5 }], retailOpts)).toThrow(/MRP/);
    expect(() => computeBill([], retailOpts)).toThrow(/at least one/);
    expect(() => computeBill([{ lineNo: 1, productId: 'x', description: 'x', quantity: 1, unitPrice: 10, gstRatePercent: 5, discount: { type: 'AMOUNT', value: 11 } }], retailOpts)).toThrow(/exceeds/);
  });
  it('handles weight-based loose items', () => {
    const bill = computeBill([{ lineNo: 1, productId: 'sugar', description: 'Sugar loose', quantity: '0.750', unitPrice: 44, gstRatePercent: 0 }], { ...retailOpts, roundToRupee: false });
    expect(bill.grandTotal.toFixed(2)).toBe('33.00');
  });
});

describe('payments', () => {
  it('split cash + UPI with change', () => {
    const s = settlePayments(581, [{ method: 'CASH', amount: 281, tendered: 300 }, { method: 'UPI', amount: 300, reference: 'RRN123' }]);
    expect(s.status).toBe('PAID');
    expect(s.changeDue.toFixed(2)).toBe('19.00');
  });
  it('never confirms UPI without a reference', () => {
    expect(() => settlePayments(100, [{ method: 'UPI', amount: 100 }])).toThrow(/reference/);
    const s = settlePayments(100, [{ method: 'UPI', amount: 100, status: 'PENDING' }]);
    expect(s.status).toBe('AWAITING_CONFIRMATION');
    expect(s.confirmedPaid.toFixed(2)).toBe('0.00');
  });
  it('partial payment leaves balance and needs credit approval', () => {
    const s = settlePayments(500, [{ method: 'CASH', amount: 200 }]);
    expect(s.status).toBe('PARTIALLY_PAID');
    expect(s.balanceDue.toFixed(2)).toBe('300.00');
    expect(s.requiresCreditApproval).toBe(true);
  });
  it('rejects overpayment', () => expect(() => settlePayments(100, [{ method: 'CASH', amount: 150 }])).toThrow(/exceed/));
});

describe('transfer reconciliation', () => {
  it('flags 40 dispatched / 38 received as a 2-box shortage valued at cost', () => {
    const r = reconcileTransfer([{ transferItemId: 't1', productId: 'oil-box', batchId: 'b1', dispatchedQty: 40, receivedGoodQty: 38, receivedDamagedQty: 0, unitCost: '1850.00' }]);
    expect(r.isMatched).toBe(false);
    expect(r.lines[0].kinds).toEqual(['SHORTAGE']);
    expect(r.totalShortageQty.toString()).toBe('2');
    expect(r.totalShortageValue.toFixed(2)).toBe('3700.00');
  });
  it('matches complete receipts, flags damage and excess', () => {
    expect(reconcileTransfer([{ transferItemId: 'a', productId: 'p', batchId: null, dispatchedQty: 10, receivedGoodQty: 10, receivedDamagedQty: 0, unitCost: 1 }]).isMatched).toBe(true);
    const r = reconcileTransfer([{ transferItemId: 'a', productId: 'p', batchId: null, dispatchedQty: 10, receivedGoodQty: 9, receivedDamagedQty: 2, unitCost: 5 }]);
    expect(r.lines[0].kinds).toEqual(['EXCESS', 'DAMAGED']);
    expect(r.totalDamagedValue.toFixed(2)).toBe('10.00');
  });
});

describe('shift cash and journals', () => {
  it('computes cashier variance', () => {
    const r = reconcileShiftCash({ openingCash: 2000, cashSales: 15430.5, cashRefunds: 120, cashPaidIn: 0, cashPaidOut: 500, countedCash: 16800 });
    expect(r.expectedCash.toFixed(2)).toBe('16810.50');
    expect(r.status).toBe('SHORT');
    expect(r.variance.toFixed(2)).toBe('-10.50');
  });
  it('rejects unbalanced journals', () => {
    expect(() => assertBalancedJournal([{ accountCode: 'CASH', debit: 100, credit: 0 }, { accountCode: 'SALES', debit: 0, credit: 99.99 }])).toThrow(/Debits/);
    expect(() => assertBalancedJournal([{ accountCode: 'CASH', debit: 100, credit: 0 }, { accountCode: 'SALES', debit: 0, credit: 100 }])).not.toThrow();
  });
});
