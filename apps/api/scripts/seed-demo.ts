/**
 * Seeds a SYNTHETIC demonstration organisation through the real API, so every
 * record goes through the same validation, ledger and audit paths as production.
 * All names, prices and quantities are invented and labelled [SYNTHETIC].
 *
 *   APP_DATABASE_URL=postgres://cbos_app:...@localhost/cbos_dev DEMO_PASSWORD=... pnpm db:seed
 */
import 'reflect-metadata';
import { randomBytes } from 'crypto';
import { createApp } from '../src/main';
import { DbService } from '../src/db/db.service';
import { ProvisioningService } from '../src/masters/provisioning.service';

const ORG = process.env.DEMO_ORG_CODE ?? 'citybazar-demo';
const PASSWORD = process.env.DEMO_PASSWORD ?? randomBytes(9).toString('base64url');
const day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);

async function main() {
  const app = await createApp();
  await app.listen(0);
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  const call = async (token: string | null, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const db = app.get(DbService);
  const exists = await db.pool.query('SELECT 1 FROM organisations WHERE code = $1', [ORG]);
  if (exists.rowCount) { console.log(`Organisation ${ORG} already exists; nothing to do.`); await app.close(); return; }
  await db.tx(null, (c) => app.get(ProvisioningService).provision(c, { code: ORG, name: '[SYNTHETIC] City Bazar Demo', stateCode: '27', owner: { username: 'owner', fullName: '[SYNTHETIC] Owner', password: PASSWORD } }));
  const login = async (u: string) => (await call(null, '/auth/login', { orgCode: ORG, username: u, password: PASSWORD })).token as string;
  const o = await login('owner');
  const wh = (await call(o, '/locations', { code: 'WH', name: '[SYNTHETIC] Main warehouse', type: 'WAREHOUSE', stateCode: '27' })).id;
  const sm = (await call(o, '/locations', { code: 'SM', name: '[SYNTHETIC] Supermarket', type: 'STORE', stateCode: '27' })).id;
  const st = async (loc: string, code: string, kind: string, extra: object = {}) => (await call(o, '/storage-locations', { locationId: loc, code, name: code, kind, ...extra })).id;
  const fz: Record<string, string> = {};
  for (const [code, note] of [['FZ-01', 'Vanilla products'], ['FZ-02', 'Strawberry products'], ['FZ-03', 'Chocolate products'], ['FZ-04', 'Bulk ice cream packs'], ['FZ-05', 'Cones'], ['FZ-06', 'Family packs']]) {
    fz[code] = await st(wh, code, 'FREEZER', { allocationNote: note, tempMinC: -25, tempMaxC: -15, capacityUnits: 400 });
  }
  const rackA = await st(wh, 'R-A-01', 'RACK'), rackB = await st(wh, 'R-B-01', 'RACK');
  const shelf = await st(sm, 'AISLE-1', 'SHELF'), smFz = await st(sm, 'SM-FZ-1', 'FREEZER', { tempMinC: -25, tempMaxC: -15 });
  const tax: Record<string, string> = {};
  for (const [c, r] of [['GST0', '0'], ['GST5', '5'], ['GST12', '12'], ['GST18', '18']]) tax[c] = (await call(o, '/tax-rates', { code: c, gstRate: r, effectiveFrom: '2025-01-01' })).id;
  const P: Record<string, string> = {};
  const prod = async (k: string, b: object) => { P[k] = (await call(o, '/products', b)).id; };
  await prod('oil', { sku: 'SYN-OIL-1L', name: '[SYNTHETIC] Sunflower Oil 1L pouch', baseUom: 'PCS', taxRateId: tax.GST5, mrp: '165', retailPrice: '155', wholesalePrice: '148', hsnCode: '1512', units: [{ uomCode: 'BOX', factorToBase: '12' }], barcodes: [{ barcode: '8901000000011', uomCode: 'PCS' }, { barcode: '8901000000012', uomCode: 'BOX' }] });
  await prod('atta', { sku: 'SYN-ATTA-5', name: '[SYNTHETIC] Wheat Atta 5kg', baseUom: 'PCS', taxRateId: tax.GST0, mrp: '290', retailPrice: '275', hsnCode: '1101', isPerishable: true, maxCoverDays: 10, barcodes: [{ barcode: '8901000000021', uomCode: 'PCS' }] });
  await prod('sugar', { sku: 'SYN-SUGAR', name: '[SYNTHETIC] Sugar (loose)', baseUom: 'KG', taxRateId: tax.GST5, retailPrice: '46', isWeighed: true, isBatchTracked: false, units: [{ uomCode: 'G', factorToBase: '0.001' }] });
  await prod('chips', { sku: 'SYN-CHIPS', name: '[SYNTHETIC] Masala Chips 50g', baseUom: 'PCS', taxRateId: tax.GST12, mrp: '20', retailPrice: '20', barcodes: [{ barcode: '8901000000041', uomCode: 'PCS' }] });
  await prod('cola', { sku: 'SYN-COLA', name: '[SYNTHETIC] Cola 750ml', baseUom: 'PCS', taxRateId: tax.GST18, mrp: '40', retailPrice: '40', units: [{ uomCode: 'CASE', factorToBase: '24' }], barcodes: [{ barcode: '8901000000051', uomCode: 'PCS' }] });
  for (const [k, flavour, fzCode] of [['van', 'Vanilla', 'FZ-01'], ['str', 'Strawberry', 'FZ-02'], ['choc', 'Chocolate', 'FZ-03']]) {
    await prod(k, { sku: `SYN-IC-${k.toUpperCase()}`, name: `[SYNTHETIC] ${flavour} Ice Cream 700ml`, baseUom: 'PCS', taxRateId: tax.GST18, mrp: '220', retailPrice: '210', isPerishable: true, variantAttributes: { flavour }, barcodes: [{ barcode: `89010001${k.length}${fzCode.slice(-1)}001`, uomCode: 'PCS' }] });
  }
  const sup = (await call(o, '/suppliers', { code: 'SYN-SUP', name: '[SYNTHETIC] Konkan Distributors', stateCode: '27', paymentTermsDays: 15 })).id;
  const users = [['whmgr', 'WAREHOUSE_MANAGER', wh], ['whstaff', 'WAREHOUSE_STAFF', wh], ['receiver', 'RECEIVING_CLERK', sm], ['smmgr', 'STORE_MANAGER', sm], ['cashier', 'CASHIER', sm], ['whcashier', 'CASHIER', wh]];
  for (const [u, role, loc] of users) await call(o, '/users', { username: u, fullName: `[SYNTHETIC] ${u}`, password: PASSWORD, roles: [{ roleCode: role, locationId: loc }] });
  const vehicle = (await call(o, '/vehicles', { registrationNo: 'MH08SY1234', description: '[SYNTHETIC] Tempo' })).id;
  const driver = (await call(o, '/drivers', { name: '[SYNTHETIC] Driver Ramesh', phone: '9000000001' })).id;
  const c1 = (await call(o, '/devices', { locationId: sm, kind: 'POS_TERMINAL', code: 'C1', name: 'Counter 1' })).id;
  await call(o, '/devices', { locationId: sm, kind: 'POS_TERMINAL', code: 'C2', name: 'Counter 2' });
  await call(o, '/devices', { locationId: wh, kind: 'POS_TERMINAL', code: 'W1', name: 'Warehouse counter' });

  await call(o, '/goods-receipts', { supplierId: sup, locationId: wh, supplierInvoiceNo: 'SYN-INV-1001', items: [
    { productId: P.oil, uomCode: 'BOX', receivedQty: '60', freeQty: '2', rate: '1700', batchNo: 'SYN-OIL-A', expiryDate: day(240), storageLocationId: rackA },
    { productId: P.atta, uomCode: 'PCS', receivedQty: '80', rate: '240', batchNo: 'SYN-ATTA-A', expiryDate: day(45), storageLocationId: rackB },
    { productId: P.sugar, uomCode: 'KG', receivedQty: '200', rate: '40', storageLocationId: rackB },
    { productId: P.chips, uomCode: 'PCS', receivedQty: '300', rate: '14', batchNo: 'SYN-CH-A', expiryDate: day(20), storageLocationId: rackA },
    { productId: P.cola, uomCode: 'CASE', receivedQty: '10', rate: '720', batchNo: 'SYN-COLA-A', expiryDate: day(150), storageLocationId: rackA },
    { productId: P.van, uomCode: 'PCS', receivedQty: '40', rate: '150', batchNo: 'SYN-VAN-1', expiryDate: day(25), storageLocationId: fz['FZ-01'] },
    { productId: P.van, uomCode: 'PCS', receivedQty: '60', rate: '150', batchNo: 'SYN-VAN-2', expiryDate: day(120), storageLocationId: fz['FZ-01'] },
    { productId: P.str, uomCode: 'PCS', receivedQty: '50', rate: '150', batchNo: 'SYN-STR-1', expiryDate: day(90), storageLocationId: fz['FZ-02'] },
    { productId: P.choc, uomCode: 'PCS', receivedQty: '50', rate: '155', batchNo: 'SYN-CHOC-1', expiryDate: day(90), storageLocationId: fz['FZ-03'] },
  ] });

  const T = { whmgr: await login('whmgr'), whstaff: await login('whstaff'), receiver: await login('receiver'), smmgr: await login('smmgr'), cashier: await login('cashier') };
  // Scenario 1: the 40 sent / 38 received oil transfer (left OPEN for the demo)
  const t1 = await call(T.smmgr, '/transfers', { fromLocationId: wh, toLocationId: sm, items: [{ productId: P.oil, uomCode: 'BOX', quantity: '40' }, { productId: P.chips, uomCode: 'PCS', quantity: '120' }] });
  await call(T.whmgr, `/transfers/${t1.id}/approve`, {});
  const p1 = await call(T.whstaff, `/transfers/${t1.id}/pick`, {});
  await call(T.whstaff, `/transfers/${t1.id}/dispatch`, { vehicleId: vehicle, driverId: driver, driverAckName: '[SYNTHETIC] Driver Ramesh', sealNo: 'SYN-SEAL-77', packageCount: 50, lines: p1.lines.map((l: any) => ({ lineId: l.id, dispatchedQty: l.picked_qty_base })) });
  await call(T.receiver, `/transfers/${t1.id}/receive`, { packageCount: 48, sealIntact: true, driverAckName: '[SYNTHETIC] Driver Ramesh', lines: p1.lines.map((l: any) => ({ lineId: l.id, receivedGoodQty: l.product_id === P.oil ? String(Number(l.picked_qty_base) - 24) : l.picked_qty_base, storageLocationId: shelf })) });
  // Scenario 2: a transfer awaiting approval
  await call(T.smmgr, '/transfers', { fromLocationId: wh, toLocationId: sm, items: [{ productId: P.van, uomCode: 'PCS', quantity: '20' }] });
  // Some counter sales
  const shift = await call(T.cashier, '/pos/shifts', { terminalId: c1, openingCash: '2000' });
  const sale = (lines: object[], payments: object[]) => call(T.cashier, '/pos/invoices', { clientTxnId: randomBytes(8).toString('hex'), terminalId: c1, shiftId: shift.id, lines, payments });
  await sale([{ barcode: '8901000000011', quantity: '2' }, { barcode: '8901000000041', quantity: '3' }], [{ method: 'CASH', amount: '370', tendered: '500' }]);
  await sale([{ barcode: '8901000000012', quantity: '1' }], [{ method: 'UPI', amount: '1860', reference: 'SYN-RRN-0001' }]);
  await sale([{ barcode: '8901000000041', quantity: '5' }], [{ method: 'UPI', amount: '100', status: 'PENDING' }]);

  console.log('\nSYNTHETIC demo organisation created.');
  console.log(`  Organisation code: ${ORG}`);
  console.log(`  Users: owner, whmgr, whstaff, receiver, smmgr, cashier, whcashier`);
  console.log(`  Password (all demo users): ${PASSWORD}`);
  await app.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
