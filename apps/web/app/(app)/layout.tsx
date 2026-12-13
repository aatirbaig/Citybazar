'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { getToken } from '@/lib/api';
import { Shell } from '@/components/shell';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  useEffect(() => { if (!getToken()) router.replace('/login'); else setReady(true); }, [router]);
  if (!ready) return null;
  return <Shell>{children}</Shell>;
}
