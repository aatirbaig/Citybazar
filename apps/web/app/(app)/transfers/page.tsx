'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, inr, dt } from '@/lib/api';
import { Button, Card, Loading, ErrorBox, Empty, PageHeader, StatusBadge } from '@/components/ui';

export default function Transfers() {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const q = useQuery({ queryKey: ['transfers'], queryFn: () => api<any[]>('/transfers') });
  const locs = useQuery({ queryKey: ['locations'], queryFn: () => api<any[]>('/locations') });
  const [f, setF] = useState({ fromLocationId: '', toLocationId: '', productQ: '', productId: '', uomCode: 'BOX', quantity: '' });
  const prods = useQuery({ queryKey: ['products', f.productQ], queryFn: () => api<any[]>(`/products?q=${encodeURIComponent(f.productQ)}`), enabled: f.productQ.length >= 2 });
  const create = useMutation({
    mutationFn: () => api('/transfers', { body: { fromLocationId: f.fromLocationId, toLocationId: f.toLocationId, items: [{ productId: f.productId, uomCode: f.uomCode, quantity: f.quantity }] } }),
    onSuccess: (t) => router.push(`/transfers/${t.id}`),
  });
  const physical = (locs.data ?? []).filter((l) => ['STORE', 'WAREHOUSE'].includes(l.type));
  return (
    <div className="space-y-4">
      <PageHeader title="Stock transfers" subtitle="Warehouse to store movements with custody at every step." actions={<Button variant="primary" onClick={() => setCreating((c) => !c)}>New transfer</Button>} />
      {creating && (
        <Card title="Request a transfer">
          <div className="grid grid-cols-2 gap-3 p-4 lg:grid-cols-6">
            <label><span className="label">From</span><select className="input" value={f.fromLocationId} onChange={(e) => setF({ ...f, fromLocationId: e.target.value })}><option value="" />{physical.map((l) => <option key={l.id} value={l.id}>{l.code}</option>)}</select></label>
            <label><span className="label">To</span><select className="input" value={f.toLocationId} onChange={(e) => setF({ ...f, toLocationId: e.target.value })}><option value="" />{physical.map((l) => <option key={l.id} value={l.id}>{l.code}</option>)}</select></label>
            <label className="col-span-2"><span className="label">Product</span><input className="input" list="prods" value={f.productQ} onChange={(e) => { const p = prods.data?.find((x) => x.name === e.target.value); setF({ ...f, productQ: e.target.value, productId: p?.id ?? '' }); }} placeholder="Type to search" />
              <datalist id="prods">{prods.data?.map((p) => <option key={p.id} value={p.name}>{p.sku}</option>)}</datalist></label>
            <label><span className="label">Unit</span><input className="input" value={f.uomCode} onChange={(e) => setF({ ...f, uomCode: e.target.value.toUpperCase() })} /></label>
            <label><span className="label">Quantity</span><input className="input num" inputMode="decimal" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></label>
          </div>
          <div className="flex items-center gap-3 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800"><Button variant="primary" disabled={!f.productId || !f.quantity || create.isPending} onClick={() => create.mutate()}>Submit request</Button><ErrorBox error={create.error} /></div>
        </Card>
      )}
      <Card>
        {q.isLoading ? <Loading /> : q.error ? <div className="p-4"><ErrorBox error={q.error} /></div> : q.data?.length ? (
          <table className="tbl"><thead><tr><th>Transfer</th><th>Route</th><th>Status</th><th>Requested</th><th className="text-right">Open shortage</th></tr></thead>
            <tbody>{q.data.map((t) => (
              <tr key={t.id} className="cursor-pointer" onClick={() => router.push(`/transfers/${t.id}`)}>
                <td><Link href={`/transfers/${t.id}`} className="font-mono text-xs font-medium text-accent">{t.transfer_no}</Link></td>
                <td>{t.from_code} → {t.to_code}</td><td><StatusBadge s={t.status} /></td><td className="text-xs">{dt(t.requested_at)}</td>
                <td className="num text-right">{t.open_discrepancies ? <span className="font-medium text-red-600">{inr(t.open_shortage_value)}</span> : '—'}</td>
              </tr>))}</tbody></table>
        ) : <Empty>No transfers yet.</Empty>}
      </Card>
    </div>
  );
}
