# City Bazar OS

AI-native retail ERP and offline-first POS by **Caelion**. First deployment: City Bazar, Chiplun.

Current state: core foundation (inventory ledger, warehouse accountability, stock transfer reconciliation, POS billing, offline POS engine, web shell). See [docs/DEVELOPMENT_STATUS.md](docs/DEVELOPMENT_STATUS.md) for exactly what is done and tested, and [docs/TEST_REPORT.md](docs/TEST_REPORT.md) for the latest results.

```
packages/domain   business rules (GST, bills, FEFO, payments, reconciliation)
apps/api          NestJS + PostgreSQL API
apps/pos          offline POS engine (SQLite + sync)
apps/web          Next.js back office and counter UI
docs/             product, architecture, schema, API, AI, security, migration, tests, status, deployment
```

Quick start: [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md). All demo and test data is synthetic and labelled `[SYNTHETIC]`.
