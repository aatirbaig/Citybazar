# Test report

Run date: 2026-12-13 (UTC). Environment: development container, Intel Xeon 2.30 GHz (4 vCPU), Node 22, PostgreSQL 16.15, SQLite 3.53 (better-sqlite3).
All data is synthetic. These are development results, **not** production measurements.

Command: `pnpm -r --workspace-concurrency=1 test`

| Suite | Tests | Result |
|---|---|---|
| `packages/domain` – domain.test | 26 | 26 passed |
| `apps/pos` – pos-engine.test | 8 | 8 passed |
| `apps/api` – auth-tenancy.e2e | 10 | 10 passed |
| `apps/api` – warehouse.e2e | 13 | 13 passed |
| `apps/api` – transfers.e2e | 14 | 14 passed |
| `apps/api` – pos.e2e | 19 | 19 passed |
| `apps/api` – offline-sync.e2e | 5 | 5 passed |
| **Total** | **95** | **95 passed, 0 failed** |

API tests run against a real PostgreSQL database created fresh per run, connecting as a non-owner role so row-level security applies.

## Mandatory scenarios from the brief

| Scenario | Covered by |
|---|---|
| Successful barcode billing | pos.e2e "bills case and piece barcodes…" |
| Incorrect barcode handling | pos.e2e "rejects unknown barcodes"; pos-engine offline |
| Discounts and tax calculation | domain GST/bill tests; pos.e2e exact GST split |
| Multiple payment methods | pos.e2e split cash + UPI |
| Partial payments | domain payments; pos.e2e credit/partial |
| Returns and exchanges | pos.e2e returns (exchange = return + new bill; no dedicated flow yet) |
| Batch-level stock deductions | pos.e2e FEFO deduction; transfers FEFO pick |
| Purchase receiving | warehouse.e2e GRN suite |
| Duplicate invoice detection | pos.e2e retry + 5 simultaneous submissions |
| Offline billing | pos-engine; offline-sync.e2e |
| Unexpected shutdown recovery | pos-engine SIGKILL test (process kill, not power loss) |
| Network reconnection | offline-sync.e2e network down → up |
| Duplicate synchronisation prevention | pos-engine + offline-sync.e2e lost-acknowledgement |
| Concurrent transactions | pos.e2e parallel counters for last units |
| Negative inventory prevention | warehouse.e2e, pos.e2e |
| Partial stock receiving | transfers.e2e (40/38), warehouse GRN rejection |
| Dispatch of 40 boxes and receipt of 38 | transfers.e2e |
| Freezer location search | warehouse.e2e locate |
| Expiry-based picking | domain FEFO; warehouse locate; transfers pick |
| Financial journal balancing | domain journal; e2e "every journal is balanced" |
| Cashier reconciliation | domain shift; pos.e2e shift close |
| Tenant isolation | auth-tenancy.e2e (API + raw SQL RLS) |
| Unauthorised access attempts | auth-tenancy.e2e |
| AI incorrect-data handling | **Not tested** – AI not built |
| Backup restoration | **Not tested** – backup tooling not built |

## Performance (offline POS engine, 100,003 synthetic SKUs)

Measured by `apps/pos/test/pos-engine.test.ts` on the container above:

| Metric | Target | Measured p95 |
|---|---|---|
| Barcode lookup | < 150 ms | 0.03 ms |
| Product name search | < 200 ms | 13.3 ms |
| Full offline bill (scan + compute + durable commit) | — | 2.2 ms |
| Catalogue load (100k SKUs) | — | 576 ms |

Not yet measured: 20-counter server load test, hardware (scanner/printer) latency, low-end counter PCs.

## Manual checks
Web app built with `next build` and exercised in headless Chrome against the synthetic seed: login, overview, transfer detail with open shortage, product finder (FEFO order), POS scan of case + quantity barcodes. Screenshots are in the project files. No automated UI tests yet.
