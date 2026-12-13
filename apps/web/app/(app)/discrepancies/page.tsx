'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, inr, qtyFmt, dt } from '@/lib/api';
import { Card, Loading, ErrorBox, Empty, PageHeader, StatusBadge } from '@/components/ui';

export default function Discrepancies() {
  const [status, setStatus] = useState('OPEN');
  const q = useQuery({ queryKey: ['discrepancies', status], queryFn: () => api<any[]>(`/discrepancies${status ? `?status=${status}` : ''}`) });
  return (
    <div className="space-y-4">
      <PageHeader title="Discrepancies" subtitle="Shortages, damage and excess found when stock changes hands. Nothing closes silently." actions={
        <select className="input w-36" value={status} onChange={(e) => setStatus(e.target.value)}><option value="OPEN">Open</option><option value="RESOLVED">Resolved</option><option value="">All</option></select>} />
      <Card>
        {q.isLoading ? <Loading /> : q.error ? <div className="p-4"><ErrorBox error={q.error} /></div> : q.data?.length ? (
          <table className="tbl"><thead><tr><th>No.</th><th>Kind</th><th>Product</th><th>Transfer / trip</th><th>Vehicle · driver</th><th className="text-right">Qty</th><th className="text-right">Value</th><th>Status</th><th>Raised</th></tr></thead>
            <tbody>{q.data.map((d) => (
              <tr key={d.id}>
                <td className="font-mono text-xs">{d.discrepancy_no}</td><td><StatusBadge s={d.kind.replace('TRANSFER_', '')} /></td><td>{d.product}</td>
                <td>{d.transfer_no ? <Link className="text-accent" href={`/transfers/${d.ref_id}`}>{d.transfer_no}</Link> : '—'} <span className="text-xs text-zinc-500">{d.trip_no}</span></td>
                <td className="text-xs">{d.registration_no ?? '—'} · {d.driver_name ?? '—'}</td>
                <td className="num text-right">{qtyFmt(d.quantity)}</td><td className="num text-right font-medium">{inr(d.value)}</td>
                <td><StatusBadge s={d.status} />{d.resolution && <div className="text-xs text-zinc-500">{d.resolution.replace(/_/g, ' ').toLowerCase()} by {d.resolved_by_name}</div>}</td><td className="text-xs">{dt(d.created_at)}</td>
              </tr>))}</tbody></table>
        ) : <Empty>No discrepancies in this view.</Empty>}
      </Card>
    </div>
  );
}
