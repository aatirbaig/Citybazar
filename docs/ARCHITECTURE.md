# Architecture

## Principles
1. **Reliability first, intelligence second, scale third.**
2. Deterministic code owns money, tax, stock and payments. AI may read verified data and propose actions; it never posts them.
3. Every stock change is a ledger movement. Nothing is overwritten; corrections are new movements or reversal journals.
4. Stock never disappears: goods in a vehicle sit in a `TRANSIT` location, written-off goods in a `LOSS` location.
5. Multi-tenant from day one (row-level security), but City Bazar specifics live in data and settings, not code.

## Monorepo
```
packages/domain   Pure TypeScript business rules, shared by server, POS and web (no I/O)
apps/api          NestJS modular monolith + PostgreSQL (REST, /api/v1)
apps/pos          Offline-first POS engine: SQLite catalogue, durable outbox, sync engine
apps/web          Next.js back-office and counter UI (Tailwind, TanStack Query)
services/ai       (planned) Python FastAPI: forecasting, OCR, assistant tools, vision
```

## Modular monolith (apps/api)
Modules: auth, audit, masters (locations, storage, products, parties, users, devices), inventory (ledger, balances, finder, adjustments, temperature), purchasing (PO, GRN), transfers (custody chain, discrepancies), pos (shifts, invoices, payments, returns, prints, sync), accounting (posting), approvals/notifications, dashboard.

Every request runs inside one database transaction (`DbService.tx`) with `app.org_id` set, so PostgreSQL RLS scopes every query to one tenant. Serialization failures and deadlocks are retried.

### Stock ledger
`LedgerService.post` is the only code path that changes `stock_balances`:
- Decrements are atomic `UPDATE … SET quantity = quantity + delta`; a `CHECK (quantity >= 0)` makes overselling impossible even under concurrency.
- Each leg appends an immutable `inventory_ledger` row with the resulting balance, user, reference and counterpart location.
- Allocation for sales and transfers locks candidate rows (`FOR UPDATE`) and applies FEFO (`packages/domain/fefo.ts`), skipping expired batches.

### Transfer custody chain
```
REQUESTED → APPROVED → PICKED (FEFO + reservations) → DISPATCHED (stock → TRANSIT, vehicle, driver, seal, trip)
  → receive (blind count) → automatic reconciliation → RECEIVED | DISCREPANCY → resolve each discrepancy → CLOSED
```
Separation of duties (configurable, on by default): requester ≠ approver, loader/dispatcher ≠ receiver, nobody in the chain resolves its discrepancy.

### POS
- Online: the server resolves prices from the master, computes the bill with the domain engine, allocates FEFO batches, records payments, posts the journal and returns the invoice. `clientTxnId` makes every submission idempotent.
- Offline: `apps/pos` keeps the catalogue in SQLite (WAL, `synchronous=FULL`), writes invoices to a durable outbox with a terminal-specific number series (`<LOC>/<TERM>X/<seq>`), and syncs batches to `/pos/sync`. The server recomputes totals, rejects mismatches, deduplicates on `clientTxnId`, and turns stock shortfalls from offline sales into discrepancies rather than negative stock.
- Electronic payments are `PENDING` until a reference is supplied; only `CONFIRMED` payments count as paid.

### Accounting
Balanced journals are posted for GRNs, sales, returns and discrepancy write-offs. Balance is checked in code and again by a deferred constraint trigger at commit. Journals are append-only.

### Audit
`audit_logs` is a per-tenant hash chain (each row hashes its content + previous hash). `GET /audit/verify` recomputes the chain and reports the first tampered row.

## Planned components
- **Desktop POS shell**: Electron (better-sqlite3 already used) wrapping `apps/pos` + the web POS screen; hardware layer for ESC/POS printers, scales, cash drawer.
- **Background jobs / outbox**: Redis + BullMQ for notifications, expiry sweeps, sync fan-out.
- **AI service**: Python FastAPI calling the API through permission-scoped tool endpoints (see AI_FEATURES.md).
- **Caelion Vision**: separate on-premise service reading the Dahua NVR over RTSP/ONVIF on the store LAN; posts review events, never verdicts.

## Architecture decision records (short form)
| # | Decision | Why |
|---|---|---|
| 1 | Raw SQL + `pg` instead of an ORM | Full control of locking, constraints and transactions on the ledger |
| 2 | Row-level security for tenancy | A missed `WHERE org_id` cannot leak data |
| 3 | Session tokens stored hashed, prefixed with org id | Revocable sessions; tenant known before lookup |
| 4 | Shared domain package | Offline POS and server compute identical totals |
| 5 | TRANSIT and LOSS system locations | Missing goods stay visible until explicitly resolved |
| 6 | Manager override with second person's credentials | Works at the counter without a separate device |
