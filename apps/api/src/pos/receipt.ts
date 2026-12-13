/** Renders a 42-column (80mm) thermal receipt. Printer drivers (ESC/POS) consume this text. */
export function renderThermalReceipt(inv: any, duplicate: boolean, width = 42): string {
  const center = (s: string) => ' '.repeat(Math.max(0, Math.floor((width - s.length) / 2))) + s;
  const lr = (l: string, r: string) => l.slice(0, width - r.length - 1).padEnd(width - r.length) + r;
  const rule = '-'.repeat(width);
  const out: string[] = [];
  out.push(center(inv.header.orgName), center(inv.header.locationName));
  if (inv.header.orgGstin) out.push(center(`GSTIN ${inv.header.orgGstin}`));
  out.push(center(duplicate ? 'TAX INVOICE (DUPLICATE)' : 'TAX INVOICE'), rule);
  out.push(lr(`Bill: ${inv.invoiceNo}`, ''), lr(new Date(inv.billedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), `Cashier ${inv.cashier}`));
  if (inv.customer) out.push(lr(`Customer: ${inv.customer.name ?? ''} ${inv.customer.phone}`, ''));
  out.push(rule);
  for (const i of inv.items) {
    out.push(i.description.slice(0, width));
    out.push(lr(`  ${Number(i.quantity)} ${i.uom} x ${i.unitPrice}${Number(i.discount) ? ` -${i.discount}` : ''}`, i.lineTotal));
  }
  out.push(rule);
  const t = inv.totals;
  out.push(lr('Taxable value', t.taxable));
  if (Number(t.igst)) out.push(lr('IGST', t.igst)); else out.push(lr('CGST', t.cgst), lr('SGST', t.sgst));
  if (Number(t.cess)) out.push(lr('Cess', t.cess));
  if (Number(t.roundOff)) out.push(lr('Round off', t.roundOff));
  out.push(lr('TOTAL', `Rs ${t.grandTotal}`));
  if (Number(t.discount)) out.push(lr('You saved', t.discount));
  out.push(rule);
  for (const p of inv.payments) out.push(lr(`${p.method}${p.status !== 'CONFIRMED' ? ` (${p.status})` : ''}`, p.amount));
  out.push(rule, center('Thank you. Visit again.'));
  return out.join('\n');
}
