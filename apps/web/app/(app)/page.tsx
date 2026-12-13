'use client';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api, inr, qtyFmt } from '@/lib/api';
import { Card, Kpi, Loading, ErrorBox, Empty, PageHeader, StatusBadge, SyntheticNotice } from '@/components/ui';

const sum = (rows: any[], k: string) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);

export default function Overview() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api('/dashboard/summary'), refetchInterval: 60000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data;
  const revenue = sum(d.sales, 'revenue'), cost = sum(d.sales, 'cost'), taxable = sum(d.sales, 'taxable');
  const stockBy = (status: string) => sum(d.stockValueAtCost.filter((s: any) => s.status === status), 'value');
  const pay = (m: string) => sum(d.payments.filter((p: any) => p.method === m && p.status === 'CONFIRMED'), 'amount');
  return (
    <div className="space-y-4">
      <PageHeader title="Overview" subtitle={`Business day ${d.businessDate} (IST)`} />
      <SyntheticNotice />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 xl:grid-cols-6">
        <Kpi label="Sales today" value={inr(revenue)} hint={`${sum(d.sales, 'bills')} bills`} />
        <Kpi label="Gross profit (ex-GST)" value={inr(taxable - cost)} hint={taxable ? `${(((taxable - cost) / taxable) * 100).toFixed(1)}% margin on taxable value` : 'No sales yet'} />
        <Kpi label="Collected (confirmed)" value={inr(pay('CASH') + pay('UPI') + pay('CARD'))} hint={`Cash ${inr(pay('CASH'))} · UPI ${inr(pay('UPI'))} · Card ${inr(pay('CARD'))}`} />
        <Kpi label="Stock in transit" value={inr(stockBy('IN_TRANSIT'))} hint="At verified cost" tone={stockBy('IN_TRANSIT') > 0 ? 'amber' : undefined} />
        <Kpi label="Open discrepancies" value={d.openDiscrepancies.open} hint={`${inr(d.openDiscrepancies.shortage_value)} shortage value`} tone={d.openDiscrepancies.open ? 'red' : undefined} />
        <Kpi label="Pending approvals" value={d.pendingApprovals} hint={`${d.unconfirmedElectronicPayments.n} unconfirmed UPI/card`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Sales by location and channel">
          {d.sales.length ? (
            <table className="tbl"><thead><tr><th>Location</th><th>Channel</th><th className="text-right">Bills</th><th className="text-right">Revenue</th><th className="text-right">COGS</th></tr></thead>
              <tbody>{d.sales.map((s: any) => <tr key={s.location + s.channel}><td>{s.location}</td><td><StatusBadge s={s.channel} /></td><td className="num text-right">{s.bills}</td><td className="num text-right">{inr(s.revenue)}</td><td className="num text-right">{inr(s.cost)}</td></tr>)}</tbody></table>
          ) : <Empty>No sales recorded today.</Empty>}
        </Card>
        <Card title="Stock value at cost">
          <table className="tbl"><thead><tr><th>Location</th><th>Status</th><th className="text-right">Value</th></tr></thead>
            <tbody>{d.stockValueAtCost.map((s: any) => <tr key={s.location + s.status}><td>{s.location}</td><td><StatusBadge s={s.status} /></td><td className="num text-right">{inr(s.value)}</td></tr>)}</tbody></table>
        </Card>
        <Card title="Expiring within 30 days" actions={<Link href="/inventory" className="text-xs text-accent">Inventory →</Link>}>
          {d.expiringWithin30Days.length ? (
            <table className="tbl"><thead><tr><th>Product</th><th>Batch</th><th>Location</th><th>Expiry</th><th className="text-right">Qty</th><th className="text-right">Value</th></tr></thead>
              <tbody>{d.expiringWithin30Days.map((e: any) => <tr key={e.batch_no + e.location}><td>{e.name}</td><td className="font-mono text-xs">{e.batch_no}</td><td>{e.location}</td><td>{e.expiry_date}</td><td className="num text-right">{qtyFmt(e.quantity)}</td><td className="num text-right">{inr(e.value)}</td></tr>)}</tbody></table>
          ) : <Empty>Nothing expiring in the next 30 days.</Empty>}
        </Card>
        <Card title="Active transfers" actions={<Link href="/transfers" className="text-xs text-accent">Transfers →</Link>}>
          {d.activeTransfers.length ? <div className="flex flex-wrap gap-3 p-4">{d.activeTransfers.map((t: any) => <div key={t.status} className="flex items-center gap-2"><StatusBadge s={t.status} /><span className="num text-sm font-medium">{t.n}</span></div>)}</div> : <Empty>No transfers in progress.</Empty>}
        </Card>
      </div>
      <p className="text-xs text-zinc-500">How these numbers are calculated: {d.methodology}</p>
    </div>
  );
}
