'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, dt } from '@/lib/api';
import { Button, Card, Loading, ErrorBox, Empty, PageHeader, Badge } from '@/components/ui';

export default function Approvals() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['approvals'], queryFn: () => api<any[]>('/approvals') });
  const decide = useMutation({ mutationFn: (v: { id: string; approve: boolean }) => api(`/approvals/${v.id}/decision`, { body: { approve: v.approve } }), onSuccess: () => qc.invalidateQueries({ queryKey: ['approvals'] }) });
  const notes = useQuery({ queryKey: ['notifications'], queryFn: () => api<any[]>('/notifications') });
  return (
    <div className="space-y-4">
      <PageHeader title="Approvals and alerts" subtitle="Requests you are allowed to decide. You cannot approve your own request." />
      <ErrorBox error={decide.error} />
      <Card title="Pending approvals">
        {q.isLoading ? <Loading /> : q.data?.length ? (
          <table className="tbl"><thead><tr><th>Kind</th><th>Requested by</th><th>Reason</th><th>Lines</th><th>When</th><th /></tr></thead>
            <tbody>{q.data.map((a) => (
              <tr key={a.id}><td><Badge tone="amber">{a.kind.replace(/_/g, ' ').toLowerCase()}</Badge></td><td>{a.requested_by}</td><td>{a.payload.reason}</td><td className="num">{a.payload.lines?.length ?? '—'}</td><td className="text-xs">{dt(a.created_at)}</td>
                <td className="text-right"><div className="flex justify-end gap-1"><Button size="sm" variant="primary" onClick={() => decide.mutate({ id: a.id, approve: true })}>Approve</Button><Button size="sm" onClick={() => decide.mutate({ id: a.id, approve: false })}>Reject</Button></div></td></tr>))}</tbody></table>
        ) : <Empty>Nothing waiting for you.</Empty>}
      </Card>
      <Card title="Alerts">
        {notes.data?.length ? <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">{notes.data.map((n) => (
          <li key={n.id} className="flex gap-3 px-4 py-2.5"><Badge tone={n.severity === 'CRITICAL' ? 'red' : n.severity === 'WARNING' ? 'amber' : 'gray'}>{n.severity.toLowerCase()}</Badge><div><div className="text-sm font-medium">{n.title}</div><div className="text-sm text-zinc-500">{n.body}</div><div className="text-xs text-zinc-400">{dt(n.created_at)}</div></div></li>))}</ul>
          : <Empty>No alerts.</Empty>}
      </Card>
    </div>
  );
}
