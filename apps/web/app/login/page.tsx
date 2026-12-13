'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, setToken } from '@/lib/api';
import { Button, ErrorBox } from '@/components/ui';

export default function Login() {
  const router = useRouter();
  const [f, setF] = useState({ orgCode: '', username: '', password: '' });
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await api('/auth/login', { body: f }); setToken(r.token); router.push('/'); } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <div><h1 className="text-base font-semibold">Sign in to City Bazar OS</h1><p className="text-sm text-zinc-500">Retail ERP and POS by Caelion</p></div>
        {(['orgCode', 'username', 'password'] as const).map((k) => (
          <label key={k} className="block"><span className="label">{{ orgCode: 'Organisation code', username: 'Username', password: 'Password' }[k]}</span>
            <input className="input" type={k === 'password' ? 'password' : 'text'} autoComplete={k === 'password' ? 'current-password' : 'off'} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} required /></label>
        ))}
        <ErrorBox error={err} />
        <Button variant="primary" className="w-full justify-center" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
    </div>
  );
}
