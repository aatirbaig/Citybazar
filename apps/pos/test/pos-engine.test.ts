import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';
import { PosStore, SyncEngine, SyncTransport, SyncResult } from '../src';
import { syntheticCatalog } from './fixtures';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'cbos-pos-')), 'pos.sqlite');
const p95 = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length * 0.95)];

describe('local catalogue and offline billing', () => {
  let store: PosStore;
  beforeAll(() => { store = new PosStore(tmp()); store.loadCatalog(syntheticCatalog()); });
  afterAll(() => store.close());

  it('bills offline with no network: case barcode, piece barcode and grams', () => {
    const r = store.createInvoice({
      lines: [{ barcode: '8900000000012', quantity: '1' }, { barcode: '8900000000021', quantity: '3' }, { productId: 'p-sugar', uomCode: 'G', quantity: '750' }],
      payments: [{ method: 'CASH', amount: '1893', tendered: '2000' }],
    });
    expect(r.invoiceNo).toBe('SM1/C1X/000001');
    expect(r.bill.grandTotal.toFixed(2)).toBe('1893.00'); // same figure the server computes (see api pos.e2e)
    expect(r.changeDue).toBe('107.00');
    expect(store.outbox()[0]).toMatchObject({ status: 'PENDING', invoice_no: 'SM1/C1X/000001' });
  });

  it('numbers invoices sequentially without gaps or reuse', () => {
    const a = store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    const b = store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    expect([a.invoiceNo, b.invoiceNo]).toEqual(['SM1/C1X/000002', 'SM1/C1X/000003']);
  });

  it('keeps UPI as pending (never confirmed offline) and refuses credit and big discounts offline', () => {
    const upi = store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'UPI', amount: '20', reference: 'customer-shown-screen' }] });
    expect(upi.paymentStatus).toBe('AWAITING_CONFIRMATION');
    expect(() => store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '10' }] })).toThrow(/fully paid/);
    expect(() => store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '5', discount: { type: 'PERCENT', value: '20' } }], payments: [{ method: 'CASH', amount: '80' }] })).toThrow(/approval/);
    expect(() => store.createInvoice({ lines: [{ barcode: '0000', quantity: '1' }], payments: [] })).toThrow(/not in the local catalogue/);
  });
});

describe('performance with 100,000 SKUs (local SQLite)', () => {
  const results: Record<string, number> = {};
  let store: PosStore;
  beforeAll(() => {
    store = new PosStore(tmp());
    const t0 = performance.now();
    store.loadCatalog(syntheticCatalog(100_000));
    results.catalogLoadMs = performance.now() - t0;
  });
  afterAll(() => {
    store.close();
    writeFileSync(join(__dirname, '..', 'perf-results.json'), JSON.stringify({ measuredAt: new Date().toISOString(), skus: 100003, ...results }, null, 2));
  });

  it('barcode lookup p95 is under 150 ms', () => {
    const times: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const code = String(7000000000000 + Math.floor(Math.random() * 100_000));
      const t = performance.now(); const hit = store.lookupBarcode(code); times.push(performance.now() - t);
      expect(hit).not.toBeNull();
    }
    results.barcodeP95Ms = p95(times);
    expect(results.barcodeP95Ms).toBeLessThan(150);
  });

  it('name search p95 is under 200 ms', () => {
    const terms = ['rice', 'item 9999', 'biscuit', 'oil', 'GEN-5432', 'tea'];
    const times: number[] = [];
    for (let i = 0; i < 120; i++) {
      const t = performance.now(); store.search(terms[i % terms.length]); times.push(performance.now() - t);
    }
    results.searchP95Ms = p95(times);
    expect(results.searchP95Ms).toBeLessThan(200);
  });

  it('full offline bill (scan + compute + durable commit) p95', () => {
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t = performance.now();
      store.createInvoice({ lines: [{ barcode: String(7000000000000 + i) , quantity: '2' }, { barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '210' }] });
      times.push(performance.now() - t);
    }
    results.offlineBillP95Ms = p95(times);
    expect(results.offlineBillP95Ms).toBeLessThan(200);
  });
});

describe('durability and crash recovery', () => {
  it('survives SIGKILL mid-billing: every committed invoice is intact and numbering resumes without reuse', async () => {
    const path = tmp();
    const s0 = new PosStore(path); s0.loadCatalog(syntheticCatalog()); s0.close();
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', join(__dirname, 'crash-writer.ts'), path], { cwd: join(__dirname, '..') });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (b) => { if (String(b).includes('READY')) setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 150); });
      child.on('error', reject);
      child.stderr.on('data', (b) => process.stderr.write(b));
    });
    await new Promise((r) => child.on('exit', r));
    const s = new PosStore(path);
    const rows = s.outbox();
    expect(rows.length).toBeGreaterThanOrEqual(20);
    rows.forEach((r, i) => expect(r.seq).toBe(i + 1)); // contiguous, no partial rows
    const next = s.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    expect(next.invoiceNo).toBe(`SM1/C1X/${String(rows.length + 1).padStart(6, '0')}`);
    expect(s.db.pragma('integrity_check', { simple: true })).toBe('ok');
    s.close();
  });
});

describe('sync engine', () => {
  class FakeServer implements SyncTransport {
    applied = new Map<string, string>();
    mode: 'up' | 'down' | 'lose-ack' = 'up';
    calls = 0;
    async push(_device: string, invoices: any[]) {
      this.calls++;
      if (this.mode === 'down') throw new Error('ECONNREFUSED');
      const results: SyncResult[] = invoices.map((inv) => {
        const dup = this.applied.has(inv.clientTxnId);
        if (!dup) this.applied.set(inv.clientTxnId, `srv-${this.applied.size + 1}`);
        return { clientTxnId: inv.clientTxnId, result: dup ? 'DUPLICATE' : 'APPLIED', invoiceId: this.applied.get(inv.clientTxnId) };
      });
      if (this.mode === 'lose-ack') { this.mode = 'up'; throw new Error('socket hang up after server commit'); }
      return { results };
    }
  }

  it('keeps invoices pending while offline, then syncs exactly once even when an acknowledgement is lost', async () => {
    const store = new PosStore(tmp()); store.loadCatalog(syntheticCatalog());
    for (let i = 0; i < 30; i++) store.createInvoice({ lines: [{ barcode: '8900000000021', quantity: '1' }], payments: [{ method: 'CASH', amount: '20' }] });
    const server = new FakeServer();
    const engine = new SyncEngine(store, server, 10);

    server.mode = 'down';
    const r1 = await engine.syncOnce();
    expect(r1.failed).toBe(true);
    expect(store.stats().PENDING.count).toBe(30);

    server.mode = 'lose-ack'; // first batch is applied on the server but the reply never arrives
    const r2 = await engine.syncOnce();
    expect(r2.failed).toBe(true);
    expect(server.applied.size).toBe(10);

    const r3 = await engine.syncOnce();
    expect(r3).toMatchObject({ failed: false, duplicates: 10, synced: 20 });
    expect(server.applied.size).toBe(30); // nothing applied twice
    expect(store.stats()).toEqual({ SYNCED: { count: 30, total: '600.00' } });
    store.close();
  });
});
