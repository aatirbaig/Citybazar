import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { computeBill, settlePayments, d, toBaseQty, DomainError, BillLineInput, ProductUnit, PaymentInput } from '@cbos/domain';

/** Shape of GET /api/v1/pos/catalog */
export interface CatalogSnapshot {
  generatedAt: string;
  terminal: { id: string; code: string; locationId: string; locationCode: string; stateCode: string; locationType: string };
  settings: { roundToRupee: boolean; posDiscountApprovalPercent: number | string };
  products: Array<{ id: string; sku: string; name: string; base_uom: string; mrp: string | null; retail_price: string; price_includes_tax: boolean; hsn_code: string | null; gst_rate: string; cess_rate: string }>;
  units: Array<{ product_id: string; uom_code: string; factor_to_base: string; allows_fraction: boolean }>;
  barcodes: Array<{ product_id: string; barcode: string; uom_code: string }>;
}

export interface OfflineLine { barcode?: string; productId?: string; uomCode?: string; quantity: string; discount?: { type: 'PERCENT' | 'AMOUNT'; value: string } }
export interface OfflinePayment { method: 'CASH' | 'UPI' | 'CARD'; amount: string; tendered?: string; reference?: string }

export type OutboxStatus = 'PENDING' | 'SYNCED' | 'REJECTED';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, sku TEXT NOT NULL, name TEXT NOT NULL, name_lc TEXT NOT NULL, base_uom TEXT NOT NULL, mrp TEXT, retail_price TEXT NOT NULL,
  price_includes_tax INTEGER NOT NULL, hsn_code TEXT, gst_rate TEXT NOT NULL, cess_rate TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS products_name ON products(name_lc);
CREATE INDEX IF NOT EXISTS products_sku ON products(sku);
CREATE TABLE IF NOT EXISTS units (product_id TEXT NOT NULL, uom_code TEXT NOT NULL, factor_to_base TEXT NOT NULL, allows_fraction INTEGER NOT NULL, PRIMARY KEY (product_id, uom_code));
CREATE TABLE IF NOT EXISTS barcodes (barcode TEXT PRIMARY KEY, product_id TEXT NOT NULL, uom_code TEXT NOT NULL);
-- Durable outbox: an invoice exists locally the moment its row commits; sync only changes status.
CREATE TABLE IF NOT EXISTS outbox (
  client_txn_id TEXT PRIMARY KEY, invoice_no TEXT NOT NULL UNIQUE, seq INTEGER NOT NULL UNIQUE, payload TEXT NOT NULL, grand_total TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','SYNCED','REJECTED')), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  server_invoice_id TEXT, created_at TEXT NOT NULL, synced_at TEXT);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, seq);
`;

/**
 * Local store for one POS terminal. Offline cash billing needs nothing but this
 * file: no network, no AI. WAL + synchronous=FULL makes every committed invoice
 * survive power loss.
 */
export class PosStore {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  private meta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }
  private setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  get terminal(): CatalogSnapshot['terminal'] {
    const t = this.meta('terminal');
    if (!t) throw new DomainError('NOT_PROVISIONED', 'This terminal has no catalogue yet; connect once to download it');
    return JSON.parse(t);
  }

  /** Atomically replaces the local catalogue with a server snapshot. */
  loadCatalog(snap: CatalogSnapshot) {
    const prev = this.meta('terminal');
    if (prev && JSON.parse(prev).id !== snap.terminal.id) throw new DomainError('TERMINAL_MISMATCH', 'Catalogue belongs to a different terminal');
    const tx = this.db.transaction(() => {
      this.db.exec('DELETE FROM barcodes; DELETE FROM units; DELETE FROM products;');
      const ip = this.db.prepare('INSERT INTO products VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (const p of snap.products) ip.run(p.id, p.sku, p.name, p.name.toLowerCase(), p.base_uom, p.mrp, p.retail_price, p.price_includes_tax ? 1 : 0, p.hsn_code, p.gst_rate, p.cess_rate);
      const iu = this.db.prepare('INSERT INTO units VALUES (?,?,?,?)');
      for (const u of snap.units) iu.run(u.product_id, u.uom_code, u.factor_to_base, u.allows_fraction ? 1 : 0);
      const ib = this.db.prepare('INSERT INTO barcodes VALUES (?,?,?)');
      for (const b of snap.barcodes) ib.run(b.barcode, b.product_id, b.uom_code);
      this.setMeta('terminal', JSON.stringify(snap.terminal));
      this.setMeta('settings', JSON.stringify(snap.settings));
      this.setMeta('catalogGeneratedAt', snap.generatedAt);
    });
    tx();
  }

  lookupBarcode(barcode: string) {
    const r = this.db.prepare(
      `SELECT p.*, b.uom_code AS scan_uom FROM barcodes b JOIN products p ON p.id = b.product_id WHERE b.barcode = ?`).get(barcode) as any;
    return r ?? null;
  }

  search(q: string, limit = 20) {
    const s = q.trim().toLowerCase();
    if (s.length < 2) return [];
    return this.db.prepare(
      `SELECT id, sku, name, retail_price, mrp, base_uom FROM products
        WHERE name_lc LIKE ? OR sku = ? OR id IN (SELECT product_id FROM barcodes WHERE barcode = ?)
        ORDER BY (name_lc LIKE ?) DESC, name LIMIT ?`).all(`%${s}%`, q.trim(), q.trim(), `${s}%`, limit);
  }

  private product(id: string) {
    const p = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
    if (!p) throw new DomainError('UNKNOWN_PRODUCT', 'Product not in local catalogue');
    const units: ProductUnit[] = (this.db.prepare('SELECT uom_code, factor_to_base, allows_fraction FROM units WHERE product_id = ?').all(id) as any[])
      .map((u) => ({ code: u.uom_code, factorToBase: u.factor_to_base, allowsFraction: !!u.allows_fraction }));
    return { ...p, units };
  }

  /**
   * Creates and durably stores an invoice while offline. Uses the same domain
   * engine as the server, so totals match on sync. Offline limits (safety):
   * no credit, no discounts above the approval threshold, electronic payments
   * stay PENDING until confirmed online.
   */
  createInvoice(input: { lines: OfflineLine[]; payments: OfflinePayment[]; channel?: 'RETAIL' | 'WAREHOUSE_COUNTER'; now?: Date }) {
    const term = this.terminal;
    const settings = JSON.parse(this.meta('settings') ?? '{}');
    const channel = input.channel ?? (term.locationType === 'WAREHOUSE' ? 'WAREHOUSE_COUNTER' : 'RETAIL');
    const lines: BillLineInput[] = [];
    const wire: any[] = [];
    for (const [i, l] of input.lines.entries()) {
      let productId = l.productId, uom = l.uomCode;
      if (l.barcode) {
        const hit = this.lookupBarcode(l.barcode);
        if (!hit) throw new DomainError('UNKNOWN_BARCODE', `Barcode ${l.barcode} is not in the local catalogue`);
        productId = hit.id; uom = uom ?? hit.scan_uom;
      }
      const p = this.product(productId!);
      uom = uom ?? p.base_uom;
      const unit = p.units.find((u: ProductUnit) => u.code === uom);
      if (!unit) throw new DomainError('UNIT_NOT_CONFIGURED', `Unit ${uom} not configured for ${p.sku}`);
      const qtyBase = toBaseQty(p.units, uom!, l.quantity);
      const billInBase = d(unit.factorToBase).lt(1);
      const billQty = billInBase ? qtyBase.toFixed(3) : l.quantity;
      const factor = billInBase ? d(1) : d(unit.factorToBase);
      const unitPrice = d(p.retail_price).mul(factor).toFixed(2);
      lines.push({ lineNo: i + 1, productId: p.id, description: p.name, quantity: billQty, unitPrice, mrp: p.mrp ? d(p.mrp).mul(factor).toFixed(2) : null,
        gstRatePercent: p.gst_rate, cessRatePercent: p.cess_rate, hsnCode: p.hsn_code, discount: l.discount ?? { type: 'NONE' } });
      wire.push({ productId: p.id, uomCode: uom, quantity: l.quantity, unitPrice, discount: l.discount });
    }
    const bill = computeBill(lines, { priceIncludesTax: true, interState: false, roundToRupee: settings.roundToRupee ?? true, managerApprovalDiscountPercent: settings.posDiscountApprovalPercent ?? 10 });
    if (bill.requiresApproval) throw new DomainError('APPROVAL_NEEDS_NETWORK', 'Discounts above the approval limit need an online manager approval');
    const payments: PaymentInput[] = input.payments.map((p) => (p.method === 'CASH'
      ? { method: 'CASH', amount: p.amount, tendered: p.tendered }
      : { method: p.method, amount: p.amount, reference: p.reference ?? null, status: 'PENDING' }));
    const settlement = settlePayments(bill.grandTotal, payments);
    if (settlement.requiresCreditApproval) throw new DomainError('CREDIT_NEEDS_NETWORK', 'Bill must be fully paid when offline (credit needs online approval)');

    const now = (input.now ?? new Date()).toISOString();
    const clientTxnId = randomUUID();
    const tx = this.db.transaction(() => {
      const seq = Number(this.meta('nextSeq') ?? '1');
      const invoiceNo = `${term.locationCode}/${term.code}X/${String(seq).padStart(6, '0')}`;
      const payload = {
        clientTxnId, terminalId: term.id, channel, lines: wire,
        payments: payments.map((p) => ({ method: p.method, amount: d(p.amount).toFixed(2), tendered: p.tendered ? d(p.tendered).toFixed(2) : undefined, reference: p.reference ?? undefined, status: p.method === 'CASH' ? undefined : 'PENDING' })),
        offline: { invoiceNo, billedAt: now, grandTotal: bill.grandTotal.toFixed(2) },
      };
      this.db.prepare(`INSERT INTO outbox (client_txn_id, invoice_no, seq, payload, grand_total, status, created_at) VALUES (?,?,?,?,?,'PENDING',?)`)
        .run(clientTxnId, invoiceNo, seq, JSON.stringify(payload), bill.grandTotal.toFixed(2), now);
      this.setMeta('nextSeq', String(seq + 1));
      return invoiceNo;
    });
    const invoiceNo = tx.immediate();
    return { clientTxnId, invoiceNo, bill, changeDue: settlement.changeDue.toFixed(2), paymentStatus: settlement.status };
  }

  pending(limit = 50) {
    return (this.db.prepare(`SELECT client_txn_id, payload FROM outbox WHERE status = 'PENDING' ORDER BY seq LIMIT ?`).all(limit) as any[])
      .map((r) => ({ clientTxnId: r.client_txn_id as string, payload: JSON.parse(r.payload) }));
  }

  markResult(clientTxnId: string, status: OutboxStatus, info: { serverInvoiceId?: string; error?: string }) {
    this.db.prepare(`UPDATE outbox SET status = ?, server_invoice_id = coalesce(?, server_invoice_id), last_error = ?, synced_at = CASE WHEN ? = 'SYNCED' THEN ? ELSE synced_at END, attempts = attempts + 1 WHERE client_txn_id = ?`)
      .run(status, info.serverInvoiceId ?? null, info.error ?? null, status, new Date().toISOString(), clientTxnId);
  }

  markAttemptFailed(ids: string[], error: string) {
    const st = this.db.prepare(`UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE client_txn_id = ? AND status = 'PENDING'`);
    this.db.transaction(() => ids.forEach((id) => st.run(error, id)))();
  }

  stats() {
    const out: Record<string, { count: number; total: string }> = {};
    for (const r of this.db.prepare('SELECT status, grand_total FROM outbox').all() as any[]) {
      const cur = out[r.status] ?? { count: 0, total: '0.00' };
      out[r.status] = { count: cur.count + 1, total: d(cur.total).add(d(r.grand_total)).toFixed(2) };
    }
    return out;
  }

  outbox() {
    return this.db.prepare('SELECT client_txn_id, invoice_no, seq, status, attempts, last_error, grand_total FROM outbox ORDER BY seq').all() as any[];
  }
}
