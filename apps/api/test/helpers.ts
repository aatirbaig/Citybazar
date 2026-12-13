import 'reflect-metadata';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { createApp } from '../src/main';
import { DbService } from '../src/db/db.service';
import { ProvisioningService } from '../src/masters/provisioning.service';

const dbName = process.env.TEST_DB_NAME || 'cbos_test';
export const APP_URL = `postgres://cbos_app:cbos_app_test@localhost:5432/${dbName}`;
export const OWNER_URL = `postgres://postgres@localhost:5432/${dbName}`;
export const PASSWORD = 'Synthetic#Pass1';

export async function startApp(): Promise<INestApplication> {
  const app = await createApp({ databaseUrl: APP_URL, sessionTtlHours: 1, loginMaxFailures: 5, loginLockMinutes: 15 });
  await app.init();
  return app;
}

export class Api {
  constructor(private readonly app: INestApplication, public token?: string) {}
  private h(r: request.Test) { return this.token ? r.set('Authorization', `Bearer ${this.token}`) : r; }
  get(path: string) { return this.h(request(this.app.getHttpServer()).get(`/api/v1${path}`)); }
  post(path: string, body: unknown = {}) { return this.h(request(this.app.getHttpServer()).post(`/api/v1${path}`).send(body as object)); }
  as(token: string) { return new Api(this.app, token); }
}

export async function ownerQuery<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: OWNER_URL });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}

let seq = 0;
const ok = (r: request.Response, status = 201) => {
  if (r.status !== status) throw new Error(`Expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
export { ok };

export interface World {
  api: Api; orgCode: string; orgId: string;
  tokens: Record<'owner' | 'whmgr' | 'whstaff' | 'receiver' | 'smmgr' | 'cashier' | 'cashier2', string>;
  users: Record<string, string>;
  wh: string; sm: string; fz01: string; fz02: string; rackA: string; smShelf: string;
  gst5: string; gst12: string; gst18: string; exempt: string;
  oil: string; chips: string; icecream: string; sugar: string; cola: string;
  vehicle: string; driver: string; termSM: string; termWH: string; supplier: string;
}

/**
 * Builds a complete SYNTHETIC test organisation through the public API.
 * All names and numbers are invented test data, not City Bazar records.
 */
export async function buildWorld(app: INestApplication, label = 'w'): Promise<World> {
  const orgCode = `synthetic-${label}-${Date.now().toString(36)}-${++seq}`;
  const dbs = app.get(DbService);
  const { orgId } = await dbs.tx(null, (db) => app.get(ProvisioningService).provision(db, {
    code: orgCode, name: '[SYNTHETIC] Demo Bazar', stateCode: '27', gstin: '27AAAAA0000A1Z5',
    owner: { username: 'owner', fullName: '[SYNTHETIC] Owner', password: PASSWORD },
  }));
  const api = new Api(app);
  const login = async (u: string) => ok(await api.post('/auth/login', { orgCode, username: u, password: PASSWORD }), 200).token as string;
  const owner = api.as(await login('owner'));
  const wh = ok(await owner.post('/locations', { code: 'WH1', name: '[SYNTHETIC] Warehouse', type: 'WAREHOUSE', stateCode: '27' })).id;
  const sm = ok(await owner.post('/locations', { code: 'SM1', name: '[SYNTHETIC] Supermarket', type: 'STORE', stateCode: '27' })).id;
  const st = async (locationId: string, code: string, kind: string, extra: object = {}) => ok(await owner.post('/storage-locations', { locationId, code, name: code, kind, ...extra })).id;
  const fz01 = await st(wh, 'FZ-01', 'FREEZER', { allocationNote: 'Vanilla products', tempMinC: -25, tempMaxC: -15, capacityUnits: 500 });
  const fz02 = await st(wh, 'FZ-02', 'FREEZER', { allocationNote: 'Strawberry products', tempMinC: -25, tempMaxC: -15, capacityUnits: 50 });
  const rackA = await st(wh, 'R-A-01', 'RACK');
  const smShelf = await st(sm, 'S-01', 'SHELF');
  const tax = async (code: string, gstRate: string) => ok(await owner.post('/tax-rates', { code, gstRate, effectiveFrom: '2025-01-01' })).id;
  const [gst5, gst12, gst18, exempt] = [await tax('GST5', '5'), await tax('GST12', '12'), await tax('GST18', '18'), await tax('EXEMPT', '0')];
  const prod = async (b: object) => ok(await owner.post('/products', b)).id;
  const oil = await prod({ sku: 'OIL-1L', name: '[SYNTHETIC] Sunflower Oil 1L', baseUom: 'PCS', taxRateId: gst5, mrp: '160', retailPrice: '150', wholesalePrice: '140', hsnCode: '1512',
    units: [{ uomCode: 'BOX', factorToBase: '12' }], barcodes: [{ barcode: '8900000000011', uomCode: 'PCS' }, { barcode: '8900000000012', uomCode: 'BOX' }] });
  const chips = await prod({ sku: 'CHIPS-50', name: '[SYNTHETIC] Potato Chips 50g', baseUom: 'PCS', taxRateId: gst12, mrp: '20', retailPrice: '20', hsnCode: '2005', barcodes: [{ barcode: '8900000000021', uomCode: 'PCS' }] });
  const icecream = await prod({ sku: 'IC-VAN-1L', name: '[SYNTHETIC] Vanilla Ice Cream 1L', baseUom: 'PCS', taxRateId: gst18, mrp: '250', retailPrice: '240', isPerishable: true, variantAttributes: { flavour: 'Vanilla' }, barcodes: [{ barcode: '8900000000031', uomCode: 'PCS' }] });
  const sugar = await prod({ sku: 'SUGAR-LOOSE', name: '[SYNTHETIC] Sugar (loose)', baseUom: 'KG', taxRateId: exempt, retailPrice: '44', isWeighed: true, isBatchTracked: false, units: [{ uomCode: 'G', factorToBase: '0.001' }] });
  const cola = await prod({ sku: 'COLA-750', name: '[SYNTHETIC] Cola 750ml', baseUom: 'PCS', taxRateId: gst18, mrp: '40', retailPrice: '40', barcodes: [{ barcode: '8900000000041', uomCode: 'PCS' }] });
  const mk = async (username: string, roleCode: string, locationId: string | null) =>
    ok(await owner.post('/users', { username, fullName: `[SYNTHETIC] ${username}`, password: PASSWORD, roles: [{ roleCode, locationId }] })).id;
  const users: Record<string, string> = {
    whmgr: await mk('whmgr', 'WAREHOUSE_MANAGER', wh), whstaff: await mk('whstaff', 'WAREHOUSE_STAFF', wh), receiver: await mk('receiver', 'RECEIVING_CLERK', sm),
    smmgr: await mk('smmgr', 'STORE_MANAGER', sm), cashier: await mk('cashier', 'CASHIER', sm), cashier2: await mk('cashier2', 'CASHIER', sm),
  };
  const vehicle = ok(await owner.post('/vehicles', { registrationNo: 'MH08SY0001', description: '[SYNTHETIC] Tempo' })).id;
  const driver = ok(await owner.post('/drivers', { name: '[SYNTHETIC] Driver One', phone: '9000000001' })).id;
  const termSM = ok(await owner.post('/devices', { locationId: sm, kind: 'POS_TERMINAL', code: 'C1', name: 'Counter 1' })).id;
  const termWH = ok(await owner.post('/devices', { locationId: wh, kind: 'POS_TERMINAL', code: 'W1', name: 'Warehouse counter' })).id;
  const supplier = ok(await owner.post('/suppliers', { code: 'SUP1', name: '[SYNTHETIC] Supplier One', stateCode: '27' })).id;
  const tokens = { owner: owner.token!, whmgr: await login('whmgr'), whstaff: await login('whstaff'), receiver: await login('receiver'),
    smmgr: await login('smmgr'), cashier: await login('cashier'), cashier2: await login('cashier2') };
  return { api, orgCode, orgId, tokens, users, wh, sm, fz01, fz02, rackA, smShelf, gst5, gst12, gst18, exempt, oil, chips, icecream, sugar, cola, vehicle, driver, termSM, termWH, supplier };
}

export function futureDate(days: number) {
  return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
}

/** Receives synthetic opening stock through a real GRN. */
export async function receive(w: World, locationId: string, items: Array<{ productId: string; uomCode: string; receivedQty: string; rate: string; batchNo?: string; expiryDate?: string; storageLocationId: string; freeQty?: string }>) {
  return ok(await w.api.as(w.tokens.owner).post('/goods-receipts', { supplierId: w.supplier, locationId, supplierInvoiceNo: `SYN-${Date.now()}`, items }));
}
