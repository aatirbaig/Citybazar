'use client';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, inr, qtyFmt } from '@/lib/api';
import { Card, Loading, ErrorBox, Empty, PageHeader, StatusBadge } from '@/components/ui';

export default function Inventory() {
  const [locationId, setLoc] = useState('');
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState('');
  const locs = useQuery({ queryKey: ['locations'], queryFn: () => api<any[]>('/locations') });
  const q = useQuery({ queryKey: ['balances', locationId, status], queryFn: () => api<any[]>(`/inventory/balances?${new URLSearchParams({ ...(locationId && { locationId }), ...(status && { status }) })}`) });
  const rows = (q.data ?? []).filter((r) => !filter || `${r.name} ${r.sku} ${r.batch_no} ${r.storage_code}`.toLowerCase().includes(filter.toLowerCase()));
  const total = rows.reduce((a, r) => a + Number(r.value), 0);
  return (
    <div className="space-y-4">
      <PageHeader title="Inventory" subtitle="Batch-level balances from the stock ledger. Quantities are in base units." />
      <div className="flex flex-wrap gap-2">
        <select className="input w-48" value={locationId} onChange={(e) => setLoc(e.target.value)}><option value="">All locations</option>{locs.data?.map((l) => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}</select>
        <select className="input w-40" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All statuses</option>{['AVAILABLE', 'IN_TRANSIT', 'DAMAGED', 'QUARANTINE', 'EXPIRED', 'LOST'].map((s) => <option key={s}>{s}</option>)}</select>
        <input className="input w-64" placeholder="Filter product, batch, rack…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="ml-auto self-center text-sm text-zinc-500">{rows.length} rows · <span className="num font-medium text-zinc-800 dark:text-zinc-200">{inr(total)}</span> at cost</div>
      </div>
      <Card>
        {q.isLoading ? <Loading /> : q.error ? <div className="p-4"><ErrorBox error={q.error} /></div> : rows.length ? (
          <div className="max-h-[70vh] overflow-auto">
            <table className="tbl"><thead><tr><th>Product</th><th>Location</th><th>Rack / freezer</th><th>Batch</th><th>Expiry</th><th>Status</th><th className="text-right">On hand</th><th className="text-right">Reserved</th><th className="text-right">Available</th><th className="text-right">Value</th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={`${r.storage_location_id}${r.batch_id}${r.status}`}>
                  <td><div className="font-medium">{r.name}</div><div className="font-mono text-xs text-zinc-500">{r.sku}</div></td>
                  <td>{r.location_code}</td><td className="font-mono text-xs">{r.storage_code}</td><td className="font-mono text-xs">{r.batch_no}</td>
                  <td className={r.expiry_date && r.expiry_date < new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) ? 'text-amber-600' : ''}>{r.expiry_date ?? '—'}</td>
                  <td><StatusBadge s={r.status} /></td>
                  <td className="num text-right">{qtyFmt(r.quantity)}</td><td className="num text-right text-zinc-500">{qtyFmt(r.reserved)}</td><td className="num text-right font-medium">{qtyFmt(r.available)}</td><td className="num text-right">{inr(r.value)}</td>
                </tr>))}</tbody></table>
          </div>
        ) : <Empty>No stock matches these filters.</Empty>}
      </Card>
    </div>
  );
}
