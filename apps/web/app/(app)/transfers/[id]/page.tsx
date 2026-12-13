'use client';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, inr, qtyFmt, dt } from '@/lib/api';
import { Button, Card, Loading, ErrorBox, Empty, PageHeader, StatusBadge } from '@/components/ui';

const STEPS = ['REQUESTED', 'APPROVED', 'PICKED', 'DISPATCHED', 'RECEIVED', 'CLOSED'];

export default function TransferDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['transfer', id], queryFn: () => api(`/transfers/${id}`) });
  const vehicles = useQuery({ queryKey: ['vehicles'], queryFn: () => api<any[]>('/vehicles').catch(() => []) });
  const drivers = useQuery({ queryKey: ['drivers'], queryFn: () => api<any[]>('/drivers').catch(() => []) });
  const [counts, setCounts] = useState<Record<string, { good: string; damaged: string }>>({});
  const [disp, setDisp] = useState({ vehicleId: '', driverId: '', driverAckName: '', sealNo: '', packageCount: '' });
  const [rcv, setRcv] = useState({ packageCount: '', driverAckName: '', sealIntact: true });
  const [resolve, setResolve] = useState<{ id: string; resolution: string; notes: string } | null>(null);
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api(path, { method: 'POST', body: body ?? {} }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['transfer', id] }); qc.invalidateQueries({ queryKey: ['notifications'] }); setResolve(null); },
  });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const t = q.data;
  const stepIdx = STEPS.indexOf(t.status === 'DISCREPANCY' ? 'RECEIVED' : t.status);

  return (
    <div className="space-y-4">
      <PageHeader title={t.transferNo} subtitle={`${t.from.name} → ${t.to.name}`} actions={<StatusBadge s={t.status} />} />
      <ol className="flex flex-wrap items-center gap-2 text-xs">
        {STEPS.map((s, i) => <li key={s} className={`flex items-center gap-2 ${i <= stepIdx ? 'font-medium text-zinc-900 dark:text-zinc-100' : 'text-zinc-400'}`}><span className={`h-2 w-2 rounded-full ${i < stepIdx || t.status === 'CLOSED' ? 'bg-emerald-500' : i === stepIdx ? (t.status === 'DISCREPANCY' ? 'bg-red-500' : 'bg-accent') : 'bg-zinc-300 dark:bg-zinc-700'}`} />{s.toLowerCase()}{i < STEPS.length - 1 && <span className="text-zinc-300">—</span>}</li>)}
      </ol>
      <ErrorBox error={act.error} />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Custody trail" className="lg:col-span-1">
          <dl className="space-y-2 p-4 text-sm">
            <Row k="Requested" v={`${t.requestedBy} · ${dt(t.requestedAt)}`} />
            <Row k="Approved" v={t.approvedBy ? `${t.approvedBy} · ${dt(t.approvedAt)}` : '—'} />
            <Row k="Trip" v={t.dispatch ? `${t.dispatch.trip_no} · ${t.dispatch.registration_no}` : '—'} />
            <Row k="Driver" v={t.dispatch ? `${t.dispatch.driver_name} (ack: ${t.dispatch.driver_ack_name})` : '—'} />
            <Row k="Loaded / dispatched" v={t.dispatch ? `${t.dispatch.loaded_by} / ${t.dispatch.dispatched_by} · ${dt(t.dispatch.dispatched_at)}` : '—'} />
            <Row k="Seal · packages" v={t.dispatch ? `${t.dispatch.seal_no ?? 'none'} · ${t.dispatch.package_count}` : '—'} />
            <Row k="Received" v={t.receipt ? `${t.receipt.received_by} · ${dt(t.receipt.received_at)} · ${t.receipt.package_count} pkgs · seal ${t.receipt.seal_intact === false ? 'BROKEN' : 'ok'}` : '—'} />
          </dl>
        </Card>
        <Card title="Lines" className="lg:col-span-2">
          {t.lines.length ? (
            <table className="tbl"><thead><tr><th>Product</th><th>Batch · expiry</th><th>From</th><th className="text-right">Picked (base units)</th><th className="text-right">Dispatched</th><th className="text-right">Received</th><th className="text-right">Damaged</th></tr></thead>
              <tbody>{t.lines.map((l: any) => {
                const short = l.received_good_qty_base != null && Number(l.dispatched_qty_base) > Number(l.received_good_qty_base) + Number(l.received_damaged_qty_base);
                return (
                  <tr key={l.id}>
                    <td>{l.name}</td><td className="nowrap text-xs"><span className="font-mono">{l.batch_no}</span> · {l.expiry_date ?? '—'}</td><td className="font-mono text-xs">{l.from_storage_code}</td>
                    <td className="num text-right">{qtyFmt(l.picked_qty_base)}</td><td className="num text-right">{qtyFmt(l.dispatched_qty_base)}</td>
                    <td className={`num text-right ${short ? 'font-semibold text-red-600' : ''}`}>
                      {t.status === 'DISPATCHED' ? <input className="input w-20 text-right" inputMode="decimal" value={counts[l.id]?.good ?? ''} onChange={(e) => setCounts({ ...counts, [l.id]: { good: e.target.value, damaged: counts[l.id]?.damaged ?? '0' } })} /> : qtyFmt(l.received_good_qty_base)}
                    </td>
                    <td className="num text-right">{t.status === 'DISPATCHED' ? <input className="input w-16 text-right" inputMode="decimal" value={counts[l.id]?.damaged ?? '0'} onChange={(e) => setCounts({ ...counts, [l.id]: { good: counts[l.id]?.good ?? '', damaged: e.target.value } })} /> : qtyFmt(l.received_damaged_qty_base)}</td>
                  </tr>);
              })}</tbody></table>
          ) : (
            <table className="tbl"><thead><tr><th>Product</th><th className="text-right">Requested</th></tr></thead><tbody>{t.items.map((i: any) => <tr key={i.id}><td>{i.name}</td><td className="num text-right">{qtyFmt(i.requested_qty)} {i.uom_code}</td></tr>)}</tbody></table>
          )}
          <div className="flex flex-wrap items-end gap-2 border-t border-zinc-200 p-3 dark:border-zinc-800">
            {t.status === 'REQUESTED' && <Button variant="primary" onClick={() => act.mutate({ path: `/transfers/${id}/approve` })}>Approve</Button>}
            {t.status === 'APPROVED' && <Button variant="primary" onClick={() => act.mutate({ path: `/transfers/${id}/pick` })}>Generate FEFO picking list</Button>}
            {t.status === 'PICKED' && <>
              <select className="input w-40" value={disp.vehicleId} onChange={(e) => setDisp({ ...disp, vehicleId: e.target.value })}><option value="">Vehicle</option>{vehicles.data?.map((v) => <option key={v.id} value={v.id}>{v.registration_no}</option>)}</select>
              <select className="input w-40" value={disp.driverId} onChange={(e) => setDisp({ ...disp, driverId: e.target.value })}><option value="">Driver</option>{drivers.data?.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
              <input className="input w-44" placeholder="Driver acknowledgement name" value={disp.driverAckName} onChange={(e) => setDisp({ ...disp, driverAckName: e.target.value })} />
              <input className="input w-28" placeholder="Seal no." value={disp.sealNo} onChange={(e) => setDisp({ ...disp, sealNo: e.target.value })} />
              <input className="input w-24" placeholder="Packages" inputMode="numeric" value={disp.packageCount} onChange={(e) => setDisp({ ...disp, packageCount: e.target.value })} />
              <Button variant="primary" onClick={() => act.mutate({ path: `/transfers/${id}/dispatch`, body: { ...disp, packageCount: Number(disp.packageCount), lines: t.lines.map((l: any) => ({ lineId: l.id, dispatchedQty: l.picked_qty_base })) } })}>Confirm loaded &amp; dispatch</Button>
            </>}
            {t.status === 'DISPATCHED' && <>
              <input className="input w-28" placeholder="Packages" inputMode="numeric" value={rcv.packageCount} onChange={(e) => setRcv({ ...rcv, packageCount: e.target.value })} />
              <input className="input w-44" placeholder="Driver name (handover)" value={rcv.driverAckName} onChange={(e) => setRcv({ ...rcv, driverAckName: e.target.value })} />
              <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={rcv.sealIntact} onChange={(e) => setRcv({ ...rcv, sealIntact: e.target.checked })} /> Seal intact</label>
              <Button variant="primary" onClick={() => act.mutate({ path: `/transfers/${id}/receive`, body: { packageCount: Number(rcv.packageCount), driverAckName: rcv.driverAckName, sealIntact: rcv.sealIntact,
                lines: t.lines.filter((l: any) => Number(l.dispatched_qty_base) > 0).map((l: any) => ({ lineId: l.id, receivedGoodQty: counts[l.id]?.good || '0', receivedDamagedQty: counts[l.id]?.damaged || '0' })) } })}>Submit count &amp; reconcile</Button>
              <span className="text-xs text-zinc-500">Count what physically arrived. The system compares it with what was dispatched.</span>
            </>}
            {t.status === 'RECEIVED' && <Button variant="primary" onClick={() => act.mutate({ path: `/transfers/${id}/close` })}>Close transfer</Button>}
            {t.status === 'DISCREPANCY' && <span className="text-sm text-red-600">This transfer cannot be closed until every discrepancy below is resolved.</span>}
          </div>
        </Card>
      </div>

      <Card title="Discrepancies">
        {t.discrepancies.length ? (
          <table className="tbl"><thead><tr><th>No.</th><th>Kind</th><th>Product</th><th className="text-right">Qty</th><th className="text-right">Value at cost</th><th>Status</th><th /></tr></thead>
            <tbody>{t.discrepancies.map((d: any) => (
              <tr key={d.id}><td className="font-mono text-xs">{d.discrepancy_no}</td><td><StatusBadge s={d.kind.replace('TRANSFER_', '')} /></td><td>{d.product}</td><td className="num text-right">{qtyFmt(d.quantity)}</td><td className="num text-right font-medium">{inr(d.value)}</td>
                <td><StatusBadge s={d.status} />{d.resolution_notes && <div className="max-w-xs text-xs text-zinc-500">{d.resolution.replace(/_/g, ' ').toLowerCase()}: {d.resolution_notes}</div>}</td>
                <td className="text-right">{d.status !== 'RESOLVED' && <Button size="sm" onClick={() => setResolve({ id: d.id, resolution: d.kind === 'TRANSFER_SHORTAGE' ? 'WRITTEN_OFF' : 'ACCEPTED', notes: '' })}>Resolve…</Button>}</td></tr>))}</tbody></table>
        ) : <Empty>No discrepancies{t.receipt ? ': dispatched and received quantities match.' : ' yet.'}</Empty>}
        {resolve && (
          <div className="flex flex-wrap items-end gap-2 border-t border-zinc-200 p-3 dark:border-zinc-800">
            <select className="input w-60" value={resolve.resolution} onChange={(e) => setResolve({ ...resolve, resolution: e.target.value })}>
              {['FOUND_AT_DESTINATION', 'RETURNED_TO_SOURCE', 'WRITTEN_OFF', 'RECOVERED_FROM_RESPONSIBLE', 'ACCEPTED'].map((r) => <option key={r} value={r}>{r.replace(/_/g, ' ').toLowerCase()}</option>)}
            </select>
            <input className="input min-w-[320px] flex-1" placeholder="What happened? (required, at least 10 characters)" value={resolve.notes} onChange={(e) => setResolve({ ...resolve, notes: e.target.value })} />
            <Button variant="primary" onClick={() => act.mutate({ path: `/discrepancies/${resolve.id}/resolve`, body: { resolution: resolve.resolution, notes: resolve.notes } })}>Record resolution</Button>
            <Button variant="ghost" onClick={() => setResolve(null)}>Cancel</Button>
          </div>
        )}
      </Card>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return <div className="grid grid-cols-[120px_1fr] gap-2"><dt className="text-zinc-500">{k}</dt><dd>{v}</dd></div>;
}
