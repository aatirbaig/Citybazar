'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api, qtyFmt } from '@/lib/api';
import { Card, Loading, ErrorBox, Empty, PageHeader, Badge } from '@/components/ui';

function Locate() {
  const params = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [term, setTerm] = useState(params.get('q') ?? '');
  useEffect(() => { const t = setTimeout(() => setTerm(q), 250); return () => clearTimeout(t); }, [q]);
  const r = useQuery({ queryKey: ['locate', term], queryFn: () => api<any[]>(`/inventory/locate?q=${encodeURIComponent(term)}`), enabled: term.trim().length >= 2 });
  const groups = new Map<string, any[]>();
  for (const h of r.data ?? []) groups.set(`${h.product_id}|${h.location_code}`, [...(groups.get(`${h.product_id}|${h.location_code}`) ?? []), h]);
  return (
    <div className="space-y-4">
      <PageHeader title="Find product" subtitle="Search by name, flavour, SKU or barcode to get the exact rack or freezer, in first-expiry-first-out picking order." />
      <input autoFocus className="input h-11 text-base" placeholder="e.g. vanilla, oil, 8900000000031" value={q} onChange={(e) => setQ(e.target.value)} />
      {r.isFetching && <Loading />}
      <ErrorBox error={r.error} />
      {term.length >= 2 && r.data && !r.data.length && <Empty>No available stock found for “{term}”.</Empty>}
      <div className="grid gap-3 lg:grid-cols-2">
        {[...groups.values()].map((hits) => (
          <Card key={hits[0].product_id + hits[0].location_code} title={<span>{hits[0].name} <span className="ml-1 font-normal text-zinc-500">at {hits[0].location_code}</span></span>}>
            <table className="tbl"><thead><tr><th>Pick</th><th>Where</th><th>Batch</th><th>Expiry</th><th className="text-right">Qty</th></tr></thead>
              <tbody>{hits.map((h) => (
                <tr key={h.storage_location_id + h.batch_no}>
                  <td><Badge tone={h.pick_sequence === '1' ? 'green' : 'gray'}>#{h.pick_sequence}</Badge></td>
                  <td><div className="font-mono text-sm font-semibold">{h.storage_code}</div><div className="text-xs text-zinc-500">{h.kind.toLowerCase()}{h.allocation_note ? ` · ${h.allocation_note}` : ''}</div></td>
                  <td className="font-mono text-xs">{h.batch_no}</td><td>{h.expiry_date ?? '—'}</td>
                  <td className="num text-right font-medium">{qtyFmt(Number(h.quantity) - Number(h.reserved))}{Number(h.reserved) > 0 && <div className="text-xs text-zinc-500">{qtyFmt(h.reserved)} reserved</div>}</td>
                </tr>))}</tbody></table>
          </Card>
        ))}
      </div>
    </div>
  );
}
export default function Page() { return <Suspense fallback={<Loading />}><Locate /></Suspense>; }
