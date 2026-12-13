'use client';
import { ReactNode } from 'react';

export function Button({ children, variant = 'default', size = 'md', className = '', ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'default' | 'primary' | 'danger' | 'ghost'; size?: 'sm' | 'md' }) {
  const v = {
    default: 'border border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800',
    primary: 'bg-accent text-white hover:bg-indigo-500 shadow-sm',
    danger: 'bg-red-600 text-white hover:bg-red-500',
    ghost: 'hover:bg-zinc-100 dark:hover:bg-zinc-800',
  }[variant];
  const s = size === 'sm' ? 'h-7 px-2 text-xs' : 'h-8 px-3 text-sm';
  return <button {...p} className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${v} ${s} ${className}`}>{children}</button>;
}

export function Card({ title, actions, children, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900 ${className}`}>
      {title && <header className="flex items-center justify-between border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-800"><h2 className="text-sm font-semibold">{title}</h2><div className="flex gap-2">{actions}</div></header>}
      <div>{children}</div>
    </section>
  );
}

const TONES: Record<string, string> = {
  gray: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-500/10 dark:text-emerald-400',
  amber: 'bg-amber-50 text-amber-800 ring-amber-600/20 dark:bg-amber-500/10 dark:text-amber-400',
  red: 'bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-500/10 dark:text-red-400',
  blue: 'bg-indigo-50 text-indigo-700 ring-indigo-600/20 dark:bg-indigo-500/10 dark:text-indigo-300',
};
export function Badge({ tone = 'gray', children }: { tone?: keyof typeof TONES | string; children: ReactNode }) {
  return <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset ring-transparent ${TONES[tone] ?? TONES.gray}`}>{children}</span>;
}

export const STATUS_TONE: Record<string, string> = {
  REQUESTED: 'gray', APPROVED: 'blue', PICKED: 'blue', DISPATCHED: 'amber', RECEIVED: 'green', DISCREPANCY: 'red', CLOSED: 'gray', CANCELLED: 'gray',
  OPEN: 'red', INVESTIGATING: 'amber', RESOLVED: 'green', AVAILABLE: 'green', IN_TRANSIT: 'amber', DAMAGED: 'red', QUARANTINE: 'amber', EXPIRED: 'red', LOST: 'red',
  PAID: 'green', PARTIALLY_PAID: 'amber', AWAITING_CONFIRMATION: 'amber', UNPAID: 'red', CONFIRMED: 'green', PENDING: 'amber',
};
export const StatusBadge = ({ s }: { s: string }) => <Badge tone={STATUS_TONE[s] ?? 'gray'}>{s.replace(/_/g, ' ').toLowerCase()}</Badge>;

export function Kpi({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'red' | 'amber' }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className={`num mt-1 text-xl font-semibold tracking-tight ${tone === 'red' ? 'text-red-600 dark:text-red-400' : tone === 'amber' ? 'text-amber-600' : ''}`}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-zinc-500">{hint}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-sm text-zinc-500">{children}</div>;
}
export function Loading() {
  return <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <div key={i} className="h-5 animate-pulse rounded bg-zinc-100 dark:bg-zinc-800" />)}</div>;
}
export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as { code?: string; message?: string };
  return <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"><span className="font-mono text-xs">{e.code}</span> {e.message}</div>;
}
export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex items-end justify-between gap-4">
      <div><h1 className="text-lg font-semibold tracking-tight">{title}</h1>{subtitle && <p className="text-sm text-zinc-500">{subtitle}</p>}</div>
      <div className="flex gap-2">{actions}</div>
    </div>
  );
}
export function SyntheticNotice() {
  return <div className="rounded-md border border-dashed border-amber-400/60 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">Development build. Records named [SYNTHETIC] are invented demo data, not City Bazar figures.</div>;
}
