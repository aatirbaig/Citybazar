import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { startApp, buildWorld, World, PASSWORD, ok, APP_URL, ownerQuery } from './helpers';

let app: INestApplication;
let a: World;
let b: World;

beforeAll(async () => {
  app = await startApp();
  a = await buildWorld(app, 'a');
  b = await buildWorld(app, 'b');
});
afterAll(async () => app.close());

describe('authentication', () => {
  it('rejects wrong passwords without revealing which field was wrong', async () => {
    const r = await a.api.post('/auth/login', { orgCode: a.orgCode, username: 'cashier', password: 'wrong-password' });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    const r2 = await a.api.post('/auth/login', { orgCode: 'no-such-org', username: 'cashier', password: PASSWORD });
    expect(r2.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('locks an account after repeated failures', async () => {
    for (let i = 0; i < 5; i++) await a.api.post('/auth/login', { orgCode: a.orgCode, username: 'cashier2', password: 'nope-nope' });
    const r = await a.api.post('/auth/login', { orgCode: a.orgCode, username: 'cashier2', password: PASSWORD });
    expect(r.status).toBe(423);
  });

  it('requires a token and revokes it on logout', async () => {
    expect((await a.api.get('/auth/me')).status).toBe(401);
    expect((await a.api.as('garbage').get('/auth/me')).status).toBe(401);
    const t = ok(await a.api.post('/auth/login', { orgCode: a.orgCode, username: 'whstaff', password: PASSWORD }), 200).token;
    expect((await a.api.as(t).get('/auth/me')).status).toBe(200);
    expect((await a.api.as(t).post('/auth/logout')).status).toBe(204);
    expect((await a.api.as(t).get('/auth/me')).status).toBe(401);
  });

  it('never stores plaintext passwords or session tokens', async () => {
    const rows = await ownerQuery(`SELECT password_hash FROM users WHERE org_id = $1`, [a.orgId]);
    expect(rows.every((r) => r.password_hash.startsWith('scrypt$') && !r.password_hash.includes(PASSWORD))).toBe(true);
    const tok = a.tokens.cashier.split('.')[1];
    const s = await ownerQuery(`SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1`, [tok]);
    expect(s[0].n).toBe(0);
  });
});

describe('authorisation', () => {
  it('blocks actions outside a role', async () => {
    const r = await a.api.as(a.tokens.cashier).post('/products', { sku: 'X1', name: 'Not allowed', baseUom: 'PCS', taxRateId: a.gst5, retailPrice: '1' });
    expect(r.status).toBe(403);
  });
  it('enforces location scope (a supermarket cashier cannot open a warehouse counter shift)', async () => {
    const r = await a.api.as(a.tokens.cashier).post('/pos/shifts', { terminalId: a.termWH, openingCash: '0' });
    expect(r.status).toBe(403);
    const ok2 = await a.api.as(a.tokens.cashier).post('/pos/shifts', { terminalId: a.termSM, openingCash: '0' });
    expect(ok2.status).toBe(201);
  });
  it('rejects malformed input with a validation error', async () => {
    const r = await a.api.as(a.tokens.owner).post('/products', { sku: '', retailPrice: 'abc' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('tenant isolation', () => {
  it('one organisation cannot see or reference another organisation\'s data via the API', async () => {
    const prods = ok(await b.api.as(b.tokens.owner).get('/products?q=Sunflower'), 200);
    expect(prods.every((p: any) => p.id !== a.oil)).toBe(true);
    const r = await b.api.as(b.tokens.owner).get(`/storage-locations/${a.fz01}/contents`);
    expect(r.status).toBe(404);
    // using org A's product id inside org B fails as an invalid reference
    const t = await b.api.as(b.tokens.owner).post('/transfers', { fromLocationId: b.wh, toLocationId: b.sm, items: [{ productId: a.oil, uomCode: 'BOX', quantity: 1 }] });
    expect(t.status).toBe(404);
  });

  it('row-level security blocks the app role from reading or writing across tenants even with raw SQL', async () => {
    const c = new Client({ connectionString: APP_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      expect((await c.query('SELECT count(*)::int AS n FROM products')).rows[0].n).toBe(0); // no tenant set => nothing visible
      await c.query("SELECT set_config('app.org_id', $1, true)", [b.orgId]);
      expect((await c.query('SELECT count(*)::int AS n FROM products WHERE id = $1', [a.oil])).rows[0].n).toBe(0);
      await expect(c.query(`INSERT INTO categories (org_id, name) VALUES ($1, 'cross-tenant')`, [a.orgId])).rejects.toThrow(/row-level security/);
      await c.query('ROLLBACK');
    } finally { await c.end(); }
  });

  it('a token cannot be replayed against another organisation', async () => {
    const forged = `${b.orgId}.${a.tokens.owner.split('.')[1]}`;
    expect((await a.api.as(forged).get('/auth/me')).status).toBe(401);
  });
});
