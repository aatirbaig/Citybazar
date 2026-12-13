'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ReactNode, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, setToken } from '@/lib/api';

const NAV = [
  { href: '/', label: 'Overview', key: 'g o' },
  { href: '/pos', label: 'Point of sale', key: 'g b' },
  { href: '/inventory', label: 'Inventory', key: 'g i' },
  { href: '/locate', label: 'Find product', key: 'g f' },
  { href: '/transfers', label: 'Transfers', key: 'g t' },
  { href: '/discrepancies', label: 'Discrepancies', key: 'g d' },
  { href: '/approvals', label: 'Approvals', key: 'g a' },
];

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [palette, setPalette] = useState(false);
  const [q, setQ] = useState('');
  const me = useQuery({ queryKey: ['me'], queryFn: () => api('/auth/me') });
  const notes = useQuery({ queryKey: ['notifications'], queryFn: () => api<any[]>('/notifications'), refetchInterval: 30000 });
  const [dark, setDark] = useState(false);

  useEffect(() => { setDark(document.documentElement.classList.contains('dark')); }, []);
  useEffect(() => {
    let g = false;
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input,textarea,select');
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); return; }
      if (e.key === 'Escape') setPalette(false);
      if (typing) return;
      if (e.key === 'g') { g = true; setTimeout(() => (g = false), 800); return; }
      if (g) { const n = NAV.find((x) => x.key === `g ${e.key}`); if (n) router.push(n.href); g = false; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [router]);

  const results = useMemo(() => NAV.filter((n) => n.label.toLowerCase().includes(q.toLowerCase())), [q]);
  const toggleTheme = () => { const d = !dark; setDark(d); document.documentElement.classList.toggle('dark', d); localStorage.setItem('cbos.theme', d ? 'dark' : 'light'); };
  const critical = (notes.data ?? []).filter((n) => n.severity === 'CRITICAL').length;

  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r border-zinc-200 bg-white px-3 py-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mb-5 px-2">
          <div className="text-sm font-semibold tracking-tight">City Bazar OS</div>
          <div className="text-xs text-zinc-500">by Caelion</div>
        </div>
        <button onClick={() => setPalette(true)} className="mb-3 flex h-8 items-center justify-between rounded-md border border-zinc-200 px-2.5 text-xs text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800">
          Search… <kbd className="rounded border border-zinc-200 px-1 font-mono dark:border-zinc-700">⌘K</kbd>
        </button>
        <nav className="flex flex-col gap-0.5">
          {NAV.map((n) => {
            const active = n.href === '/' ? path === '/' : path.startsWith(n.href);
            return (
              <Link key={n.href} href={n.href} className={`flex items-center justify-between rounded-md px-2 py-1.5 text-sm transition ${active ? 'bg-zinc-100 font-medium dark:bg-zinc-800' : 'text-zinc-600 hover:bg-zinc-50 dark:text-zinc-400 dark:hover:bg-zinc-800/60'}`}>
                {n.label}
                {n.href === '/discrepancies' && critical > 0 && <span className="rounded bg-red-600 px-1.5 text-xs font-semibold text-white">{critical}</span>}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto space-y-2 border-t border-zinc-200 pt-3 text-xs dark:border-zinc-800">
          <div className="px-2 text-zinc-500">Signed in as <span className="font-medium text-zinc-800 dark:text-zinc-200">{me.data?.username ?? '…'}</span></div>
          <div className="flex gap-1">
            <button onClick={toggleTheme} className="flex-1 rounded-md px-2 py-1 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800">{dark ? 'Light mode' : 'Dark mode'}</button>
            <button onClick={async () => { await api('/auth/logout', { method: 'POST' }).catch(() => null); setToken(null); router.push('/login'); }} className="rounded-md px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">Sign out</button>
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-6 py-5">{children}</main>
      {palette && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-28" onClick={() => setPalette(false)}>
          <div className="w-[520px] overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Go to… or type a product to locate"
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                if (results[0]) router.push(results[0].href); else router.push(`/locate?q=${encodeURIComponent(q)}`);
                setPalette(false); setQ('');
              }}
              className="h-12 w-full border-b border-zinc-200 bg-transparent px-4 text-sm outline-none dark:border-zinc-700" />
            <ul className="max-h-72 overflow-auto py-1">
              {results.map((r) => (
                <li key={r.href}><button onClick={() => { router.push(r.href); setPalette(false); setQ(''); }} className="flex w-full justify-between px-4 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800">{r.label}<span className="font-mono text-xs text-zinc-400">{r.key}</span></button></li>
              ))}
              {!results.length && q && <li className="px-4 py-2 text-sm text-zinc-500">Press Enter to find “{q}” in racks and freezers</li>}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
