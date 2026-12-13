#!/usr/bin/env node
/**
 * Minimal, transactional SQL migration runner.
 *   DATABASE_URL   owner connection used to apply migrations
 *   APP_DB_ROLE / APP_DB_PASSWORD  optional: creates the non-owner role the API connects as.
 * Each migration runs in its own transaction and is recorded in schema_migrations.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

async function migrate({ databaseUrl, appRole, appPassword, log = console.log } = {}) {
  const client = new Client({ connectionString: databaseUrl || process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const dir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        log(`applied ${f}`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${e.message}`);
      }
    }
    const role = appRole || process.env.APP_DB_ROLE;
    if (role) {
      const pw = appPassword || process.env.APP_DB_PASSWORD;
      if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('invalid APP_DB_ROLE');
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      const pwSql = pw ? ` PASSWORD ${client.escapeLiteral(pw)}` : '';
      if (!exists.rowCount) await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS${pwSql}`);
      // App role: DML only. No DDL, cannot bypass RLS, cannot alter append-only triggers.
      await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      await client.query(`REVOKE UPDATE, DELETE ON inventory_ledger, audit_logs, journals, journal_lines, temperature_readings, invoice_prints FROM ${role}`);
    }
  } finally {
    await client.end();
  }
}

module.exports = { migrate };
if (require.main === module) {
  migrate().catch((e) => { console.error(e.message); process.exit(1); });
}
