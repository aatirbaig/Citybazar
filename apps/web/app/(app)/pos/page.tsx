'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { computeBill, d } from '@cbos/domain';
import { api, inr, qtyFmt } from '@/lib/api';
import { Button, Card, ErrorBox, Empty, PageHeader, StatusBadge, Badge } from '@/components/ui';

interface Line { key: string; productId: string; name: string; uomCode: string; quantity: string; unitPrice: string; mrp: string | null; gst: string; cess: string; billInBase: boolean; baseUom: string; factor: string; discountPct: string }
interface Catalog { products: any[]; units: any[]; barcodes: any[]; settings: any }

const uid = () => Math.random().toString(36).slice(2);

/**
 * Counter billing screen (online mode). Keyboard first:
 *  F2 scan field · type "3*<barcode>" for quantity · F3 search · F4 hold/resume · F8 pay · Esc clear payment
 * The totals preview uses the same domain engine as the server; the server's figures are authoritative.
 */
export default function Pos() {
  const qc = useQueryClient();
  const terminals = useQuery({ queryKey: ['terminals'], queryFn: () => api<any[]>('/pos/terminals') });
  const [terminalId, setTerminalId] = useState<string>('');
  useEffect(() => { const saved = localStorage.getItem('cbos.terminal'); if (saved) setTerminalId(saved); }, []);
  useEffect(() => { if (!terminalId && terminals.data?.[0]) setTerminalId(terminals.data[0].id); }, [terminals.data, terminalId]);
  const terminal = terminals.data?.find((t) => t.id === terminalId);
  const catalog = useQuery({ queryKey: ['catalog', terminalId], queryFn: () => api<Catalog>(`/pos/catalog?terminalId=${terminalId}`), enabled: !!terminalId, staleTime: 5 * 60_000 });
  const index = useMemo(() => {
    const c = catalog.data; if (!c) return null;
    const products = new Map(c.products.map((p) => [p.id, p]));
    const units = new Map<string, any[]>(); for (const u of c.units) units.set(u.product_id, [...(units.get(u.product_id) ?? []), u]);
    const barcodes = new Map(c.barcodes.map((b) => [b.barcode, b]));
    return { products, units, barcodes };
  }, [catalog.data]);

  const [lines, setLines] = useState<Line[]>([]);
  const [scan, setScan] = useState('');
  const [search, setSearch] = useState('');
  const [msg, setMsg] = useState<{ tone: 'red' | 'green'; text: string } | null>(null);
  const [cash, setCash] = useState('');
  const [upi, setUpi] = useState({ amount: '', reference: '' });
  const [override, setOverride] = useState({ username: '', password: '' });
  const [err, setErr] = useState<unknown>(null);
  const [last, setLast] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const scanRef = useRef<HTMLInputElement>(null);

  const addProduct = (productId: string, uomCode: string | undefined, qty: string) => {
    if (!index) return;
    const p = index.products.get(productId); if (!p) return;
    const uom = uomCode ?? p.base_uom;
    const unit = index.units.get(productId)?.find((u) => u.uom_code === uom);
    if (!unit) { setMsg({ tone: 'red', text: `Unit ${uom} not set up for ${p.name}` }); return; }
    const billInBase = d(unit.factor_to_base).lt(1);
    setLines((ls) => {
      const existing = ls.find((l) => l.productId === productId && l.uomCode === uom);
      if (existing) return ls.map((l) => (l === existing ? { ...l, quantity: d(l.quantity).add(d(qty)).toString() } : l));
      return [...ls, { key: uid(), productId, name: p.name, uomCode: uom, quantity: qty, unitPrice: p.retail_price, mrp: p.mrp, gst: p.gst_rate, cess: p.cess_rate, billInBase, baseUom: p.base_uom, factor: unit.factor_to_base, discountPct: '' }];
    });
    setMsg({ tone: 'green', text: `Added ${qty} ${uom} ${p.name}` });
  };

  const onScan = (e: React.SyntheticEvent) => {
    e.preventDefault();
    const raw = scan.trim(); if (!raw || !index) return;
    const [qtyPart, code] = raw.includes('*') ? raw.split('*') : ['1', raw];
    const hit = index.barcodes.get(code);
    if (!hit) { setMsg({ tone: 'red', text: `Barcode ${code} not found. Press F3 to search by name.` }); }
    else addProduct(hit.product_id, hit.uom_code, qtyPart);
    setScan('');
  };

  const preview = useMemo(() => {
    if (!lines.length || !catalog.data) return null;
    try {
      return computeBill(lines.map((l, i) => {
        const factor = l.billInBase ? d(1) : d(l.factor);
        return { lineNo: i + 1, productId: l.productId, description: l.name, quantity: l.billInBase ? d(l.quantity).mul(d(l.factor)).toFixed(3) : l.quantity,
          unitPrice: d(l.unitPrice).mul(factor).toFixed(2), mrp: l.mrp ? d(l.mrp).mul(factor).toFixed(2) : null, gstRatePercent: l.gst, cessRatePercent: l.cess,
          discount: l.discountPct ? { type: 'PERCENT' as const, value: l.discountPct } : { type: 'NONE' as const } };
      }), { priceIncludesTax: true, interState: false, roundToRupee: catalog.data.settings.roundToRupee, managerApprovalDiscountPercent: catalog.data.settings.posDiscountApprovalPercent });
    } catch (x) { return { error: (x as Error).message } as any; }
  }, [lines, catalog.data]);

  const total = preview && !preview.error ? preview.grandTotal.toFixed(2) : '0.00';
  const upiAmt = upi.amount ? d(upi.amount) : d(0);
  const cashDue = d(total).sub(upiAmt);
  const change = cash && d(cash).gt(cashDue) ? d(cash).sub(cashDue) : d(0);

  const pay = async () => {
    if (!terminal?.open_shift || !lines.length || busy) return;
    setBusy(true); setErr(null);
    const payments: any[] = [];
    if (cashDue.gt(0)) payments.push({ method: 'CASH', amount: cashDue.toFixed(2), ...(cash ? { tendered: d(cash).toFixed(2) } : {}) });
    if (upiAmt.gt(0)) payments.push(upi.reference ? { method: 'UPI', amount: upiAmt.toFixed(2), reference: upi.reference } : { method: 'UPI', amount: upiAmt.toFixed(2), status: 'PENDING' });
    try {
      const r = await api('/pos/invoices', { body: {
        clientTxnId: crypto.randomUUID(), terminalId, shiftId: terminal.open_shift.id, channel: terminal.location_type === 'WAREHOUSE' ? 'WAREHOUSE_COUNTER' : 'RETAIL',
        lines: lines.map((l) => ({ productId: l.productId, uomCode: l.uomCode, quantity: l.quantity, ...(l.discountPct ? { discount: { type: 'PERCENT', value: l.discountPct } } : {}) })),
        payments, ...(override.username ? { managerOverride: override } : {}),
      } });
      setLast(r); setLines([]); setCash(''); setUpi({ amount: '', reference: '' }); setOverride({ username: '', password: '' });
      setMsg({ tone: 'green', text: `Saved ${r.invoiceNo}${Number(r.changeDue) ? ` · change ${inr(r.changeDue)}` : ''}` });
    } catch (x) { setErr(x); } finally { setBusy(false); scanRef.current?.focus(); }
  };

  const hold = () => {
    const held = JSON.parse(localStorage.getItem('cbos.held') ?? '[]');
    if (lines.length) { localStorage.setItem('cbos.held', JSON.stringify([...held, { at: new Date().toISOString(), lines }])); setLines([]); setMsg({ tone: 'green', text: 'Bill held. F4 again to resume.' }); }
    else if (held.length) { setLines(held[held.length - 1].lines); localStorage.setItem('cbos.held', JSON.stringify(held.slice(0, -1))); setMsg({ tone: 'green', text: 'Held bill resumed.' }); }
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'F2') { e.preventDefault(); scanRef.current?.focus(); }
      if (e.key === 'F3') { e.preventDefault(); document.getElementById('pos-search')?.focus(); }
      if (e.key === 'F4') { e.preventDefault(); hold(); }
      if (e.key === 'F8') { e.preventDefault(); pay(); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });

  const searchHits = useMemo(() => {
    if (!catalog.data || search.trim().length < 2) return [];
    const s = search.toLowerCase();
    return catalog.data.products.filter((p) => p.name.toLowerCase().includes(s) || p.sku.toLowerCase() === s).slice(0, 8);
  }, [search, catalog.data]);

  const openShift = async () => { const opening = prompt('Opening cash in drawer (₹)', '0'); if (opening == null) return; try { await api('/pos/shifts', { body: { terminalId, openingCash: opening } }); qc.invalidateQueries({ queryKey: ['terminals'] }); } catch (x) { setErr(x); } };
  const closeShift = async () => { const counted = prompt('Counted cash in drawer (₹)'); if (counted == null) return; try { const r = await api(`/pos/shifts/${terminal.open_shift.id}/close`, { body: { countedCash: counted } }); alert(`Expected ${inr(r.expectedCash)}, counted ${inr(r.countedCash)}, variance ${inr(r.variance)} (${r.result})`); qc.invalidateQueries({ queryKey: ['terminals'] }); } catch (x) { setErr(x); } };

  return (
    <div className="space-y-3">
      <PageHeader title="Point of sale" subtitle="F2 scan · 3*barcode for quantity · F3 search · F4 hold/resume · F8 pay" actions={<>
        <select className="input w-56" value={terminalId} onChange={(e) => { setTerminalId(e.target.value); localStorage.setItem('cbos.terminal', e.target.value); }}>
          {terminals.data?.map((t) => <option key={t.id} value={t.id}>{t.location_code} · {t.name}</option>)}
        </select>
        {terminal && (terminal.open_shift ? <Button onClick={closeShift}>Close shift</Button> : <Button variant="primary" onClick={openShift}>Open shift</Button>)}
      </>} />
      {!terminals.isLoading && !terminals.data?.length && <Empty>You are not assigned to any billing counter.</Empty>}
      {terminal && !terminal.open_shift && <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">Open a shift with the opening cash count before billing.</div>}
      <div className="grid gap-3 xl:grid-cols-[1fr_360px]">
        <Card>
          <form onSubmit={onScan} className="flex gap-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
            <input ref={scanRef} autoFocus className="input h-10 font-mono text-base" placeholder="Scan barcode (F2)" value={scan} onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') onScan(e); }} disabled={!index} />
            <div className="relative w-72">
              <input id="pos-search" className="input h-10" placeholder="Search name or SKU (F3)" value={search} onChange={(e) => setSearch(e.target.value)} />
              {searchHits.length > 0 && <ul className="absolute z-20 mt-1 w-full rounded-md border border-zinc-200 bg-white shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                {searchHits.map((p) => <li key={p.id}><button type="button" className="flex w-full justify-between px-3 py-1.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => { addProduct(p.id, undefined, '1'); setSearch(''); scanRef.current?.focus(); }}>{p.name}<span className="num text-zinc-500">{inr(p.retail_price)}/{p.base_uom}</span></button></li>)}
              </ul>}
            </div>
          </form>
          {msg && <div className={`px-3 py-1.5 text-sm ${msg.tone === 'red' ? 'bg-red-50 text-red-700 dark:bg-red-500/10' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10'}`}>{msg.text}</div>}
          {lines.length ? (
            <table className="tbl"><thead><tr><th>#</th><th>Item</th><th className="w-28 text-right">Qty</th><th>Unit</th><th className="text-right">Price</th><th className="w-20 text-right">Disc %</th><th className="text-right">Amount</th><th /></tr></thead>
              <tbody>{lines.map((l, i) => (
                <tr key={l.key}>
                  <td className="text-zinc-400">{i + 1}</td><td className="font-medium">{l.name}</td>
                  <td><input className="input text-right num" inputMode="decimal" value={l.quantity} onChange={(e) => setLines(lines.map((x) => (x === l ? { ...x, quantity: e.target.value } : x)))} /></td>
                  <td className="text-xs">{l.uomCode}</td>
                  <td className="num text-right">{inr(d(l.unitPrice).mul(l.billInBase ? 1 : d(l.factor)).toFixed(2))}{l.billInBase && <span className="text-xs text-zinc-500">/{l.baseUom}</span>}</td>
                  <td><input className="input text-right num" inputMode="decimal" value={l.discountPct} onChange={(e) => setLines(lines.map((x) => (x === l ? { ...x, discountPct: e.target.value } : x)))} /></td>
                  <td className="num text-right font-medium">{preview && !preview.error ? inr(preview.lines[i]?.lineTotal.toFixed(2)) : '—'}</td>
                  <td><button className="text-zinc-400 hover:text-red-600" onClick={() => setLines(lines.filter((x) => x !== l))} aria-label="Remove line">✕</button></td>
                </tr>))}</tbody></table>
          ) : <Empty>Scan an item to start a bill.</Empty>}
        </Card>
        <div className="space-y-3">
          <Card title="Payment">
            <div className="space-y-3 p-4">
              {preview?.error ? <ErrorBox error={{ code: 'BILL', message: preview.error }} /> : preview && (
                <dl className="space-y-1 text-sm">
                  <div className="flex justify-between"><dt className="text-zinc-500">Taxable</dt><dd className="num">{inr(preview.taxableValue.toFixed(2))}</dd></div>
                  <div className="flex justify-between"><dt className="text-zinc-500">CGST + SGST</dt><dd className="num">{inr(preview.cgst.add(preview.sgst).toFixed(2))}</dd></div>
                  {!preview.totalDiscount.isZero() && <div className="flex justify-between"><dt className="text-zinc-500">Discount</dt><dd className="num">−{inr(preview.totalDiscount.toFixed(2))}</dd></div>}
                  {!preview.roundOff.isZero() && <div className="flex justify-between"><dt className="text-zinc-500">Round off</dt><dd className="num">{preview.roundOff.toFixed(2)}</dd></div>}
                  {preview.requiresApproval && <Badge tone="amber">Manager approval needed for discount</Badge>}
                </dl>
              )}
              <div className="flex items-baseline justify-between border-t border-zinc-200 pt-3 dark:border-zinc-800"><span className="text-sm font-medium">Total</span><span className="num text-3xl font-semibold tracking-tight">{inr(total)}</span></div>
              <label className="block"><span className="label">UPI amount and reference (leave reference empty if not yet confirmed)</span>
                <div className="flex gap-2"><input className="input num w-28" inputMode="decimal" placeholder="0" value={upi.amount} onChange={(e) => setUpi({ ...upi, amount: e.target.value })} /><input className="input" placeholder="UPI ref / RRN" value={upi.reference} onChange={(e) => setUpi({ ...upi, reference: e.target.value })} /></div></label>
              <label className="block"><span className="label">Cash tendered (due {inr(cashDue.gt(0) ? cashDue.toFixed(2) : '0')})</span><input className="input num h-10 text-base" inputMode="decimal" value={cash} onChange={(e) => setCash(e.target.value)} /></label>
              {change.gt(0) && <div className="flex justify-between rounded-md bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300"><span>Return change</span><span className="num">{inr(change.toFixed(2))}</span></div>}
              {preview?.requiresApproval && <div className="grid grid-cols-2 gap-2"><input className="input" placeholder="Manager username" value={override.username} onChange={(e) => setOverride({ ...override, username: e.target.value })} /><input className="input" type="password" placeholder="Password" value={override.password} onChange={(e) => setOverride({ ...override, password: e.target.value })} /></div>}
              <ErrorBox error={err} />
              <Button variant="primary" className="h-11 w-full justify-center text-base" disabled={!lines.length || !terminal?.open_shift || busy} onClick={pay}>{busy ? 'Saving…' : `Pay ${inr(total)} (F8)`}</Button>
            </div>
          </Card>
          {last && (
            <Card title={<span>Last bill <span className="font-mono text-xs">{last.invoiceNo}</span></span>} actions={<StatusBadge s={last.paymentStatus} />}>
              <div className="space-y-1 p-4 text-sm">
                <div className="flex justify-between"><span>Total</span><span className="num font-medium">{inr(last.totals.grandTotal)}</span></div>
                <div className="text-xs text-zinc-500">{last.items.length} lines · {qtyFmt(last.items.reduce((a: number, i: any) => a + Number(i.quantity), 0))} units</div>
                <Button size="sm" onClick={async () => { try { const p = await api(`/pos/invoices/${last.id}/print`, { body: { format: 'THERMAL' } }); const w = window.open('', '_blank', 'width=420,height=640'); w?.document.write(`<pre style="font:12px monospace">${p.text.replace(/</g, '&lt;')}</pre>`); } catch (x) { setErr(x); } }}>Print receipt</Button>
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
