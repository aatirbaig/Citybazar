# Development status

Last updated: 2026-12-13. Status categories: **Not started · In development · Implemented · Tested · Production validated**.

"Tested" means automated tests exercise the behaviour against real PostgreSQL / SQLite in a development container.
**Nothing is Production validated.** No real City Bazar data, hardware or users have touched this system yet.

| Area | Status | Evidence / notes |
|---|---|---|
| Monorepo, build, typecheck | Tested | `pnpm -r typecheck`, `next build` pass |
| Domain engine (GST, bill, FEFO, units, payments, reconciliation, journals) | Tested | 26 unit tests (`packages/domain`) |
| Database schema, migrations, RLS tenant isolation | Tested | `auth-tenancy.e2e` raw-SQL RLS tests |
| Authentication (password, lockout, sessions, logout) | Tested | `auth-tenancy.e2e` |
| RBAC with location scope, manager override, separation of duties | Tested | all e2e suites |
| MFA, device-bound auth for POS terminals | Not started | `mfa_enabled` column and device keys exist; not enforced |
| Inventory ledger (append-only, no negative stock, balances = ledger) | Tested | `warehouse.e2e`, `transfers.e2e`, `pos.e2e` |
| Goods receiving (batches, expiry, free stock, rejection, idempotent) | Tested | `warehouse.e2e` |
| Purchase orders (create, approve) | Implemented | approval tested; receiving against PO lines only lightly covered |
| Rack and freezer mapping, product finder, capacity | Tested | `warehouse.e2e` |
| Temperature readings (manual only, excursion alerts) | Tested | sensor ingestion **Not started** |
| Stock adjustments with approval | Tested | `warehouse.e2e` |
| Expiry sweep (move expired to EXPIRED status) | Implemented | not yet covered by a test |
| Stock transfers: request → approve → FEFO pick → dispatch → receive → reconcile → resolve → close | Tested | `transfers.e2e` incl. 40/38 case |
| POS billing API: barcodes, weight, GST, discounts, approvals, split/partial/credit, returns, duplicate prints, shift close | Tested | `pos.e2e` |
| Idempotency and concurrency (duplicate submits, parallel counters) | Tested | `pos.e2e` |
| Offline POS engine (SQLite, outbox, crash recovery, sync) | Tested | `pos-engine.test`, `offline-sync.e2e` |
| Desktop POS shell (Electron/Tauri), printers, scales, cash drawer | Not started | engine is packaged to be embedded |
| Multi-counter store-level coordination (LAN) | Not started | each terminal has its own offline series today |
| Double-entry accounting (sales, returns, GRN, write-offs) | Implemented | journals balanced in tests; GST input credit, chart of accounts setup, reports **Not started** |
| GST reports, e-invoice, e-way bill | Not started | |
| Web app shell (overview, POS, inventory, finder, transfers, discrepancies, approvals) | Implemented | manually checked in headless Chrome against synthetic data; no automated UI tests |
| Owner mobile app, push notifications | Not started | notifications are stored and shown in web app |
| CRM, loyalty, B2B pricing lists, campaigns, WhatsApp, online store, delivery | Not started | customer table and B2B wholesale price exist |
| AI services (assistant, forecasting, OCR, agents) | Not started | see AI_FEATURES.md for the design |
| CCTV / Caelion Vision | Not started | discrepancy `evidence` field accepts clip references |
| Vasy migration tooling | Not started | see MIGRATION_PLAN.md |
| CI pipeline | Implemented | `.github/workflows/ci.yml`; first run happens on push |

## Known limitations (to fix next)
1. Offline invoices sync without a shift id, so offline cash is not yet in shift reconciliation.
2. POS sync authenticates as the logged-in cashier; device-key authentication is designed but not enforced.
3. Input GST / purchase tax is not modelled; GRN journals post cost excluding input tax.
4. Web token is kept in `sessionStorage`; move to an httpOnly cookie behind a BFF before production.
5. Rate limiting is per process (in-memory). Use Redis when running more than one API instance.
6. Inter-state detection uses customer GSTIN state; validate with the accountant.
