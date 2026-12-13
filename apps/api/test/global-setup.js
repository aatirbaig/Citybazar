const { Client } = require('pg');
const { migrate } = require('../scripts/migrate');

// Creates a fresh test database and applies all migrations as the owner,
// then creates the non-owner app role the API connects as (so RLS is enforced in tests).
module.exports = async () => {
  const admin = process.env.TEST_ADMIN_URL || 'postgres://postgres@localhost:5432/postgres';
  const dbName = process.env.TEST_DB_NAME || 'cbos_test';
  const c = new Client({ connectionString: admin });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${dbName}`);
  await c.end();
  const ownerUrl = admin.replace(/\/[^/]*$/, `/${dbName}`);
  await migrate({ databaseUrl: ownerUrl, appRole: 'cbos_app', appPassword: 'cbos_app_test', log: () => {} });
  process.env.TEST_OWNER_URL = ownerUrl;
  process.env.TEST_APP_URL = `postgres://cbos_app:cbos_app_test@localhost:5432/${dbName}`;
};
