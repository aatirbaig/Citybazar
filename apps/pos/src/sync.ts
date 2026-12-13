import { PosStore } from './store';

export interface SyncResult { clientTxnId: string; result: 'APPLIED' | 'DUPLICATE' | 'REJECTED'; invoiceId?: string; code?: string; message?: string }
export interface SyncTransport {
  /** POSTs a batch to /api/v1/pos/sync. Must throw on network failure or non-2xx. */
  push(deviceId: string, invoices: unknown[]): Promise<{ results: SyncResult[] }>;
}

export class HttpTransport implements SyncTransport {
  constructor(private readonly baseUrl: string, private readonly token: () => string, private readonly timeoutMs = 15000) {}
  async push(deviceId: string, invoices: unknown[]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const r = await fetch(`${this.baseUrl}/api/v1/pos/sync`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token()}` },
        body: JSON.stringify({ deviceId, invoices }),
      });
      if (!r.ok) throw new Error(`sync HTTP ${r.status}`);
      return (await r.json()) as { results: SyncResult[] };
    } finally { clearTimeout(timer); }
  }
}

export interface SyncReport { attempted: number; synced: number; duplicates: number; rejected: number; failed: boolean; error?: string }

/**
 * Pushes pending invoices oldest-first. Safe to run any number of times and
 * concurrently with billing: the server deduplicates on clientTxnId, so a batch
 * that was applied but whose response was lost is reported as DUPLICATE on retry.
 */
export class SyncEngine {
  private running = false;
  constructor(private readonly store: PosStore, private readonly transport: SyncTransport, private readonly batchSize = 25) {}

  async syncOnce(): Promise<SyncReport> {
    if (this.running) return { attempted: 0, synced: 0, duplicates: 0, rejected: 0, failed: false };
    this.running = true;
    const report: SyncReport = { attempted: 0, synced: 0, duplicates: 0, rejected: 0, failed: false };
    try {
      for (;;) {
        const batch = this.store.pending(this.batchSize);
        if (!batch.length) break;
        report.attempted += batch.length;
        let res: { results: SyncResult[] };
        try {
          res = await this.transport.push(this.store.terminal.id, batch.map((b) => b.payload));
        } catch (e) {
          this.store.markAttemptFailed(batch.map((b) => b.clientTxnId), (e as Error).message);
          report.failed = true;
          report.error = (e as Error).message;
          break;
        }
        for (const r of res.results) {
          if (r.result === 'REJECTED') { this.store.markResult(r.clientTxnId, 'REJECTED', { error: `${r.code}: ${r.message}` }); report.rejected++; }
          else { this.store.markResult(r.clientTxnId, 'SYNCED', { serverInvoiceId: r.invoiceId }); if (r.result === 'DUPLICATE') report.duplicates++; else report.synced++; }
        }
      }
    } finally { this.running = false; }
    return report;
  }
}
